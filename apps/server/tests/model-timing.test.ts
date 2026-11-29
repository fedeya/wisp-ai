import { assert, describe, it } from '@effect/vitest';
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Queue,
  Schema,
  Stream,
} from 'effect';
import { TestClock, TestConsole } from 'effect/testing';
import { serverLogging } from '#/platform/logger';
import { make } from '../src/models/model-timing.ts';
import type { Observer } from '../src/models/model-timing.ts';

const encoder = new TextEncoder();
const decodeRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
/** The records logged so far, as the server writes them. */
const logs = Effect.map(TestConsole.logLines, (lines) =>
  lines.flatMap((line) => (Predicate.isString(line) ? Option.toArray(decodeRecord(line)) : [])),
);
const event = (value: unknown) => encoder.encode('data: ' + JSON.stringify(value) + '\n\n');
const completed = (response: unknown = {}) => event({ type: 'response.completed', response });
const delta = event({ type: 'response.output_text.delta', delta: 'private ñ text' });

/** The chunks the observer passed on, and the chunks the test still has to send. */
const open = (observer: Observer) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const output = yield* Queue.unbounded<Uint8Array>();
    const running = yield* observer(Stream.fromQueue(input)).pipe(
      Stream.runForEach((chunk) => Queue.offer(output, chunk)),
      Effect.forkChild,
    );
    return { input, output, running };
  }).pipe(Effect.provide(serverLogging));

/** Observes `chunks` of a response to `body` that were all sent at once, as the log records it. */
const observeAll = (
  timing: Effect.Success<typeof make>,
  body: Record<string, unknown>,
  chunks: readonly Uint8Array[],
) =>
  Effect.gen(function* () {
    const observer = yield* timing.observe(body, yield* Clock.monotonicTimeNanos);
    yield* observer(Stream.fromIterable(chunks)).pipe(Stream.runDrain);
  }).pipe(Effect.provide(serverLogging));

/** A request of the numbered conversation. */
const conversationBody = (conversation: number) => ({
  model: 'test',
  prompt_cache_key: 'conv-' + conversation,
  input: [{ role: 'user', content: 'hi' }],
});

describe('ModelTiming', () => {
  it.effect('passes every chunk on as it arrives and logs only timings and cache metadata', () =>
    Effect.gen(function* () {
      const timing = yield* make;
      const observer = yield* timing.observe(
        { model: 'test', instructions: 'private instructions', tools: [] },
        yield* Clock.monotonicTimeNanos,
      );
      const { input, output, running } = yield* open(observer);

      yield* TestClock.adjust('150 millis');
      // No waiting for a complete line, or for the response to complete.
      for (const byte of delta) {
        yield* Queue.offer(input, Uint8Array.of(byte));
        assert.deepStrictEqual(Array.from(yield* Queue.take(output)), [byte]);
      }
      assert.deepStrictEqual(yield* logs, []);

      yield* TestClock.adjust('250 millis');
      const last = completed({
        usage: { input_tokens: 3000, input_tokens_details: { cached_tokens: 2048 } },
      });
      yield* Queue.offer(input, last);
      assert.deepStrictEqual(yield* Queue.take(output), last);
      yield* Queue.end(input);
      yield* Fiber.join(running);

      const [record, ...others] = yield* logs;
      assert.deepStrictEqual(others, []);
      assert.include(record, {
        event: 'model.timing',
        model: 'test',
        instructionsChars: 'private instructions'.length,
        tools: 0,
        firstTextMs: 150,
        totalMs: 400,
        inputTokens: 3000,
        cachedTokens: 2048,
        promptCacheKey: false,
        inputItems: 0,
      });
      assert.notInclude(JSON.stringify(record), 'private');
    }),
  );

  it.effect('measures from the moment the request was sent, in whole milliseconds', () =>
    Effect.gen(function* () {
      const timing = yield* make;
      const started = yield* Clock.monotonicTimeNanos;
      const observer = yield* timing.observe({ model: 'test' }, started);
      const { input, output, running } = yield* open(observer);

      yield* TestClock.adjust(Duration.nanos(1_600_000n));
      yield* Queue.offer(input, delta);
      yield* Queue.take(output);
      yield* TestClock.adjust(Duration.nanos(2_400_000n));
      yield* Queue.offer(input, completed());
      yield* Queue.take(output);
      yield* Queue.end(input);
      yield* Fiber.join(running);

      assert.include((yield* logs)[0], { firstTextMs: 2, totalMs: 4 });
    }),
  );

  it.effect('logs the time to the first text only, and none when no text came', () =>
    Effect.gen(function* () {
      const timing = yield* make;
      const emptyDelta = event({ type: 'response.output_text.delta', delta: '' });
      const observer = yield* timing.observe({ model: 'test' }, yield* Clock.monotonicTimeNanos);
      const { input, output, running } = yield* open(observer);

      yield* TestClock.adjust('100 millis');
      yield* Queue.offer(input, emptyDelta);
      yield* Queue.take(output);
      yield* TestClock.adjust('100 millis');
      yield* Queue.offer(input, delta);
      yield* Queue.take(output);
      yield* TestClock.adjust('100 millis');
      yield* Queue.offer(input, delta);
      yield* Queue.take(output);
      yield* Queue.offer(input, completed());
      yield* Queue.take(output);
      yield* Queue.end(input);
      yield* Fiber.join(running);
      assert.include((yield* logs)[0], { firstTextMs: 200, totalMs: 300 });

      yield* observeAll(timing, { model: 'test' }, [completed()]);
      assert.isUndefined((yield* logs)[1]?.firstTextMs);
    }),
  );

  it.effect('logs nothing for a response that breaks or is abandoned before it completes', () =>
    Effect.gen(function* () {
      const timing = yield* make;
      const observer = yield* timing.observe({ model: 'test' }, yield* Clock.monotonicTimeNanos);

      const broken = yield* observer(
        Stream.make(delta).pipe(Stream.concat(Stream.fail('network lost'))),
      ).pipe(Stream.runDrain, Effect.exit, Effect.provide(serverLogging));
      assert.deepStrictEqual(Exit.isFailure(broken) && Cause.squash(broken.cause), 'network lost');

      const { input, output, running } = yield* open(observer);
      yield* Queue.offer(input, delta);
      yield* Queue.take(output);
      yield* Fiber.interrupt(running);

      assert.deepStrictEqual(yield* logs, []);
    }),
  );

  it.effect('reads lines and characters that arrive in pieces, and drops an endless line', () =>
    Effect.gen(function* () {
      const timing = yield* make;
      const whole = completed({ usage: { input_tokens: 7 } });
      const pieces = [whole.slice(0, 9), whole.slice(9, 40), whole.slice(40)];
      const endless = encoder.encode('data: {"pad":"' + 'x'.repeat(1024 * 1024 + 1));
      const rest = encoder.encode('"}\n\n');

      yield* observeAll(timing, { model: 'test' }, pieces);
      assert.strictEqual((yield* logs).length, 1);
      assert.strictEqual((yield* logs)[0]?.inputTokens, 7);

      // What follows an unfinished line over the limit is a line of its own.
      yield* observeAll(timing, { model: 'test' }, [endless, rest, whole]);
      assert.strictEqual((yield* logs).length, 2);

      // A line that is not an event, or not JSON, is not the response's to explain.
      yield* observeAll(timing, { model: 'test' }, [
        encoder.encode(': keep-alive\n\ndata: not json\n\ndata: null\n\ndata: 5\n\n'),
        whole,
      ]);
      assert.strictEqual((yield* logs).length, 3);
    }),
  );

  it.effect('reports where a conversation rewrote earlier history, without content', () =>
    Effect.gen(function* () {
      const timing = yield* make;
      const user = { role: 'user', content: 'private question' };
      const call = { type: 'function_call', name: 'wow__query_character', arguments: '{}' };
      const output = { type: 'function_call_output', output: 'private reading' };
      const base = { model: 'test', instructions: 'same', tools: [], prompt_cache_key: 'conv-a' };
      const observeLog = Effect.fnUntraced(function* (body: Record<string, unknown>) {
        yield* observeAll(timing, body, [completed()]);
        return (yield* logs).at(-1) ?? {};
      });

      const first = yield* observeLog({ ...base, input: [user] });
      assert.include(first, { promptCacheKey: true, inputItems: 1 });
      assert.isUndefined(first.historyStable);

      const appended = yield* observeLog({ ...base, input: [user, call, output] });
      assert.include(appended, {
        inputItems: 3,
        previousItems: 1,
        historyStable: true,
        prefixChanged: false,
      });

      const rewritten = yield* observeLog({
        ...base,
        input: [user, { ...call, arguments: '{"sections":["gear"]}' }, output],
      });
      assert.include(rewritten, {
        historyStable: false,
        divergedAt: 1,
        divergedType: 'function_call',
      });
      assert.notInclude(JSON.stringify(rewritten), 'private');

      const shortened = yield* observeLog({ ...base, input: [user] });
      assert.include(shortened, { historyStable: false, divergedAt: 1, divergedType: 'removed' });

      const other = yield* observeLog({ ...base, prompt_cache_key: 'conv-b', input: [user] });
      assert.isUndefined(other.previousItems);

      const changed = yield* observeLog({ ...base, instructions: 'other', input: [user] });
      assert.include(changed, { prefixChanged: true });
    }),
  );

  it.effect('keeps only the latest conversations', () =>
    Effect.gen(function* () {
      const timing = yield* make;
      for (let conversation = 0; conversation <= 64; conversation++) {
        yield* observeAll(timing, conversationBody(conversation), [completed()]);
      }
      yield* observeAll(timing, conversationBody(0), [completed()]);
      yield* observeAll(timing, conversationBody(64), [completed()]);
      const records = yield* logs;
      assert.isUndefined(records[65]?.previousItems);
      assert.strictEqual(records[66]?.previousItems, 1);
    }),
  );
});
