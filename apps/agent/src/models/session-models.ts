// @effect-migrated
import { createHash } from 'node:crypto';
import type { LanguageModel } from 'ai';
import { Cause, Context, Duration, Effect, Layer, Schema } from 'effect';
import { ModelHost, selectedModel, type SelectedModel } from '../contract/agent-rpc.ts';
import * as Capabilities from '../config/capabilities.ts';
import { connectionModel } from './connection-model.ts';
import { HostError } from '../contract/errors.ts';

/** The model a session runs on, as the bridge's chat settings choose it. */
export type { SelectedModel };
const decodeSelectedModel = Schema.decodeUnknownEffect(selectedModel);

/** How long the host may take to say which model a session runs on. */
const SELECTION_TIMEOUT = Duration.seconds(15);
/**
 * Why a session has no model when the host did not say which one in time. A
 * `TimeoutError`, so the turn is reported as timed out.
 */
const selectionTimedOut = () =>
  new HostError({
    cause: new Cause.TimeoutError(
      `Wisp did not choose the chat's model within ${Duration.toSeconds(SELECTION_TIMEOUT)} seconds.`,
    ),
  });

/** Which model each session uses, and that model for the AI SDK. */
export class SessionModels extends Context.Service<
  SessionModels,
  {
    readonly selected: (session: string) => Effect.Effect<SelectedModel, HostError>;
    /**
     * `cache` keeps the session's requests on one provider prompt cache. The
     * model's requests run on the context of the fiber that asks for it.
     */
    readonly model: (
      session: string,
      selected: SelectedModel,
      cache: boolean,
    ) => Effect.Effect<LanguageModel, HostError>;
  }
>()('@wisp/agent/SessionModels') {
  static readonly layer = Layer.effect(
    SessionModels,
    Effect.gen(function* () {
      const host = yield* ModelHost;
      const settings = yield* Capabilities.Service;
      const webSearchEnabled = settings.read.pipe(
        Effect.map((capabilities) => capabilities.enabled('tool:web_search')),
      );
      return SessionModels.of({
        selected: Effect.fn('SessionModels.selected')(function* (session) {
          const selected = yield* host.selected(session).pipe(
            Effect.timeoutOrElse({
              duration: SELECTION_TIMEOUT,
              orElse: () => Effect.fail(selectionTimedOut()),
            }),
          );
          return yield* decodeSelectedModel(selected).pipe(
            Effect.mapError((cause) => new HostError({ cause })),
          );
        }),
        model: (session, selected, cache) =>
          connectionModel({
            selected,
            send: host.send,
            webSearchEnabled,
            cacheKey: cache
              ? 'wisp-' + createHash('sha256').update(session).digest('hex').slice(0, 32)
              : undefined,
            sessionId: session,
          }).pipe(Effect.mapError((cause) => new HostError({ cause }))),
      });
    }),
  );
}
