// @effect-migrated allow=effectRuns: the AI SDK calls the model's fetch and middleware with Promises
import { createHash } from 'node:crypto';
import type { LanguageModel } from 'ai';
import { Context, Effect, Layer, Schema } from 'effect';
import { ModelHost, selectedModel, type SelectedModel } from '../contract/agent-rpc.ts';
import * as Capabilities from '../config/capabilities.ts';
import { connectionModel } from './connection-model.ts';
import type { ModelSend } from './connection-model.ts';
import { HostError } from '../execution/engine-errors.ts';

/** The model a session runs on, as the bridge's chat settings choose it. */
export type { SelectedModel };
const decodeSelectedModel = Schema.decodeUnknownEffect(selectedModel);

/** How long the host may take to say which model a session runs on. */
const SELECTION_TIMEOUT = '15 seconds';

/**
 * The AI SDK's fetch for `host`, run with `runPromise`: it rejects with what the
 * host failed with, or with the signal's reason once the call is aborted, as
 * `fetch` rejects.
 */
export const hostSend =
  (
    host: ModelHost['Service'],
    runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
  ): ModelSend =>
  (request, signal) => {
    const sending = host.send(request).pipe(Effect.mapError((error) => error.cause));
    return runPromise(signal ? Effect.raceFirst(sending, abortedWith(signal)) : sending);
  };

/** Fails with the signal's reason once it aborts, which interrupts what it races. */
const abortedWith = (signal: AbortSignal) =>
  Effect.callback<never, unknown>((resume) => {
    const abort = () => {
      const reason: unknown = signal.reason;
      resume(Effect.fail(reason));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', abort));
  });

/** Which model each session uses, and that model for the AI SDK. */
export class SessionModels extends Context.Service<
  SessionModels,
  {
    readonly selected: (session: string) => Effect.Effect<SelectedModel, HostError>;
    /** `cache` keeps the session's requests on one provider prompt cache. */
    readonly model: (session: string, selected: SelectedModel, cache: boolean) => LanguageModel;
  }
>()('@wisp/agent/SessionModels') {
  static readonly layer = Layer.effect(
    SessionModels,
    Effect.gen(function* () {
      const host = yield* ModelHost;
      const settings = yield* Capabilities.Service;
      const context = yield* Effect.context<never>();
      const runPromise = Effect.runPromiseWith(context);
      const webSearchEnabled = settings.read.pipe(
        Effect.map((capabilities) => capabilities.enabled('tool:web_search')),
        Effect.mapError((error) => error.cause),
      );
      const send = hostSend(host, runPromise);
      return SessionModels.of({
        selected: Effect.fn('SessionModels.selected')(function* (session) {
          const selected = yield* host.selected(session).pipe(
            Effect.timeoutOrElse({
              duration: SELECTION_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  new HostError({
                    cause: new DOMException(
                      'The operation was aborted due to timeout',
                      'TimeoutError',
                    ),
                  }),
                ),
            }),
          );
          return yield* decodeSelectedModel(selected).pipe(
            Effect.mapError((cause) => new HostError({ cause })),
          );
        }),
        model: (session, selected, cache) =>
          connectionModel(
            selected,
            send,
            (signal) => runPromise(webSearchEnabled, { signal }),
            cache
              ? 'wisp-' + createHash('sha256').update(session).digest('hex').slice(0, 32)
              : undefined,
            session,
          ),
      });
    }),
  );
}
