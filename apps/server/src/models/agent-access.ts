// @effect-migrated
import { Context, Effect, Layer, Option, Stream } from 'effect';
import { Headers } from 'effect/http';
import { ModelHost } from '@wisp/agent/contract/agent-rpc';
import { HostError } from '@wisp/agent/engine';
import { ChatGPTAuth } from '#/auth';
import { CapabilitySettings } from '#/capabilities';
import { WebSearch } from '#/integrations/search';
import { SessionState } from '#/session';
import { chooseChatModel } from '#/chat';
import { ModelConnections } from './connections.ts';
import type { ModelFailures } from './model-failures.ts';
import { LatestFailures } from './latest-failures.ts';
import { layer as timingLayer, ModelTiming } from './model-timing.ts';
import { proxyModel } from './proxy.ts';

/** A failure the agent reads as its cause's message, as the server's error text was. */
const failure = (error: unknown) =>
  new HostError({ cause: new Error(error instanceof Error ? error.message : String(error)) });

/** Statuses whose response has no body, which a web `Response` must not be given. */
const bodiless = new Set([101, 204, 205, 304]);

/**
 * The in-process agent's models: the model each working chat runs on, and the
 * model proxy, which adds the player's credentials. Model requests never leave
 * the process on their way to the proxy.
 */
export const make = Effect.fnUntraced(function* (failures: ModelFailures) {
  const session = yield* SessionState;
  const connections = yield* ModelConnections;
  const capabilities = yield* CapabilitySettings;
  const webSearch = yield* WebSearch;
  // Only these services: the agent's own references, such as its clock and logger, stay in charge.
  const context = Context.pick(
    ModelConnections,
    ChatGPTAuth,
    ModelTiming,
  )(yield* Effect.context<ModelConnections | ChatGPTAuth | ModelTiming>());

  const selected = Effect.fnUntraced(function* (agentSession: string) {
    const { chats } = yield* session.get;
    const chat = chats.find(
      (chat) => chat.agentSession === agentSession && chat.status === 'working',
    );
    const settings = chat?.modelSettings;
    if (!settings) {
      return yield* Effect.fail(new Error('No model selected for this turn.'));
    }
    const models = yield* connections.models.pipe(
      Effect.catchTag('ChatGPTRequestError', (error) => Effect.fail(error.cause)),
    );
    const chosen = yield* Effect.try({
      try: () => chooseChatModel(models, settings.model, settings.effort),
      catch: (error) => error,
    });
    const selection = Option.getOrElse(yield* connections.selection(chosen.model), () => ({}));
    const webSearchAvailable =
      (yield* capabilities.enabled('tool:web_search')) &&
      (yield* webSearch.provider(chosen.model)) !== undefined;
    return {
      ...chosen,
      ...selection,
      webSearchAvailable,
      contextWindow: models.find((m) => m.slug === chosen.model)?.contextWindow,
    };
  });

  return ModelHost.of({
    selected: Effect.fn('ModelHost.selected')(function* (agentSession) {
      return yield* selected(agentSession).pipe(
        Effect.mapError((error) =>
          error instanceof Error && !error.message
            ? new HostError({
                cause: Error('Could not load model settings for this conversation.'),
              })
            : failure(error),
        ),
      );
    }),
    send: Effect.fn('ModelHost.send')(function* ({ path, headers, body }) {
      const reply = yield* proxyModel(
        { path, headers: Headers.fromInput(headers), body },
        failures,
      ).pipe(
        Effect.provideContext(context),
        Effect.mapError((error) => new HostError({ cause: new Error(error.message) })),
      );
      if (bodiless.has(reply.status)) {
        // Draining the empty body releases the provider's response.
        yield* Stream.runDrain(reply.body).pipe(Effect.ignore);
        return new Response(null, { status: reply.status, headers: reply.headers });
      }
      // A body that breaks fails the agent's read with what the transport failed with.
      const stream = yield* Stream.toReadableStreamEffect(
        reply.body.pipe(Stream.mapError((error) => error.cause)),
      );
      return new Response(stream, { status: reply.status, headers: reply.headers });
    }),
  });
});

/** The in-process agent's models, recording their failures in `LatestFailures`. */
export const layer = Layer.effect(
  ModelHost,
  Effect.gen(function* () {
    return yield* make(yield* LatestFailures);
  }),
).pipe(Layer.provide(timingLayer));
