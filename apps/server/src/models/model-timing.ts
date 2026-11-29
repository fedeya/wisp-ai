// @effect-migrated
import { createHash } from 'node:crypto';
import { Clock, Context, Effect, Layer, Option, Predicate, Ref, Schema, Stream } from 'effect';

/** The most of an unfinished line kept while waiting for its end, in decoded characters. */
const MAX_PENDING_LENGTH = 1024 * 1024;
/** How many conversations' request histories are kept. */
const KEPT_CONVERSATIONS = 64;

/** A model request's body, as the proxy reads it. */
const RequestBody = Schema.Record(Schema.String, Schema.Unknown);
type RequestBody = typeof RequestBody.Type;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** A hex digest of `text`, cut to `length` characters. */
const digest = (text: string, length: number) =>
  createHash('sha256').update(text).digest('hex').slice(0, length);

/** The value at `path` of a parsed event, or undefined where it is not an object. */
const at = (value: unknown, ...path: readonly string[]) =>
  path.reduce<unknown>(
    (current, key) => (Predicate.isObject(current) ? current[key] : undefined),
    value,
  );

/** The system and developer messages of a request, which its prefix hash covers. */
const instructionsOf = (body: RequestBody) => {
  if (Predicate.isString(body.instructions)) {
    return body.instructions;
  }
  if (!Array.isArray(body.input)) {
    return '';
  }
  const input: readonly unknown[] = body.input;
  return JSON.stringify(
    input.filter((message) => {
      const role = at(message, 'role');
      return role === 'system' || role === 'developer';
    }),
  );
};

/** What the provider's response is observed through: the same chunks, in the same order. */
export type Observer = <E, R>(
  chunks: Stream.Stream<Uint8Array, E, R>,
) => Stream.Stream<Uint8Array, E, R>;

/** The request history a conversation sent last, as hashes. */
interface Remembered {
  readonly prefixHash: string;
  readonly items: readonly string[];
}

/**
 * A prompt cache can only hit when a request starts with the previous request
 * of the same conversation. Compares per-item hashes (never content) with the
 * conversation's previous request, so the log shows whether earlier history
 * was rewritten, and where.
 */
const historyChange = (
  previous: Remembered | undefined,
  prefixHash: string,
  items: readonly string[],
  input: readonly unknown[],
) => {
  if (!previous) {
    return { inputItems: items.length };
  }
  const diverged = previous.items.findIndex((hash, index) => items[index] !== hash);
  const item = diverged >= 0 ? input[diverged] : undefined;
  return {
    inputItems: items.length,
    previousItems: previous.items.length,
    prefixChanged: previous.prefixHash !== prefixHash,
    historyStable: diverged < 0,
    divergedAt: diverged >= 0 ? diverged : undefined,
    divergedType: Predicate.isObjectOrArray(item)
      ? String(at(item, 'type') ?? at(item, 'role') ?? 'unknown').slice(0, 40)
      : diverged >= 0
        ? 'removed'
        : undefined,
  };
};

/** Watches a model response for the timings and cache use it reports, never for its content. */
export interface ModelTimingService {
  /**
   * Starts watching the response to a request that was sent at `started`, a
   * reading of `Clock.monotonicTimeNanos`. The observer passes every chunk on
   * as it arrives, and logs `model.timing` once the response completes.
   */
  readonly observe: (body: RequestBody, started: bigint) => Effect.Effect<Observer>;
}

const build = (recent: Ref.Ref<ReadonlyMap<string, Remembered>>): ModelTimingService => ({
  observe: Effect.fn('ModelTiming.observe')(function* (body: RequestBody, started: bigint) {
    const instructions = instructionsOf(body);
    const prefixHash = digest(
      JSON.stringify({ model: body.model, instructions, tools: body.tools }),
      16,
    );
    const input: readonly unknown[] = Array.isArray(body.input) ? body.input : [];
    const items = input.map((item) => digest(JSON.stringify(item), 12));
    const key = Predicate.isString(body.prompt_cache_key) ? body.prompt_cache_key : prefixHash;
    const previous = yield* Ref.modify(recent, (conversations) => {
      const next = new Map(conversations);
      next.delete(key);
      next.set(key, { prefixHash, items });
      if (next.size > KEPT_CONVERSATIONS) {
        const oldest = next.keys().next();
        if (!oldest.done) {
          next.delete(oldest.value);
        }
      }
      return [conversations.get(key), next];
    });
    const history = historyChange(previous, prefixHash, items, input);

    const elapsed = Effect.map(Clock.monotonicTimeNanos, (now) =>
      Math.round(Number(now - started) / 1_000_000),
    );
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const pending = yield* Ref.make('');
    const firstText = yield* Ref.make(Option.none<number>());

    const observeLine = Effect.fnUntraced(function* (line: string) {
      if (!line.startsWith('data:')) {
        return;
      }
      // A line that is not an event is not the response's to explain.
      const parsed = decodeEvent(line.slice(5));
      if (Option.isNone(parsed)) {
        return;
      }
      const event = parsed.value;
      const type = at(event, 'type');
      const delta = at(event, 'delta');
      if (
        type === 'response.output_text.delta' &&
        Predicate.isString(delta) &&
        delta !== '' &&
        Option.isNone(yield* Ref.get(firstText))
      ) {
        yield* Ref.set(firstText, Option.some(yield* elapsed));
      }
      if (type === 'response.completed') {
        yield* Effect.logInfo('Model timing').pipe(
          Effect.annotateLogs({
            event: 'model.timing',
            model: body.model,
            prefixHash,
            tools: Array.isArray(body.tools) ? body.tools.length : 0,
            instructionsChars: instructions.length,
            firstTextMs: Option.getOrUndefined(yield* Ref.get(firstText)),
            totalMs: yield* elapsed,
            inputTokens: at(event, 'response', 'usage', 'input_tokens'),
            cachedTokens: at(event, 'response', 'usage', 'input_tokens_details', 'cached_tokens'),
            promptCacheKey: Predicate.isString(body.prompt_cache_key),
            ...history,
          }),
        );
      }
    });

    const observeChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
      const text = (yield* Ref.get(pending)) + decoder.decode(chunk, { stream: true });
      const lines = text.split('\n');
      const rest = lines.pop() ?? '';
      yield* Effect.forEach(lines, (line) => observeLine(line.trim()), { discard: true });
      yield* Ref.set(pending, rest.length > MAX_PENDING_LENGTH ? '' : rest);
    });

    return (chunks) => Stream.tap(chunks, observeChunk);
  }),
});

/** A model timing that has seen no request yet. */
export const make = Effect.map(Ref.make<ReadonlyMap<string, Remembered>>(new Map()), build);

/**
 * Watches the model responses the proxy streams. It remembers the latest
 * request of each conversation, so one is shared by every model route of a
 * process.
 */
export class ModelTiming extends Context.Service<ModelTiming, ModelTimingService>()(
  '@wisp/server/models/ModelTiming',
) {}

/** A model timing with no request seen. */
export const layer = Layer.effect(ModelTiming, make);
