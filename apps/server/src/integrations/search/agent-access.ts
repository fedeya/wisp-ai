// @effect-migrated
import { Cause, Clock, Effect, Exit, Layer } from 'effect';
import * as WebSearchPort from '@wisp/agent/contract/web-search';
import type { WebSearchQuery } from '@wisp/protocol/search';
import { CapabilitySettings } from '#/capabilities';
import { UsageTelemetry } from '#/telemetry';
import { agentCall, agentChat, requireEnabled, SessionState, withinLimit } from '#/session';
import { defaultModel } from '#/chat';
import type { Settings } from '#/settings';
import { WebSearch } from './index.ts';

interface Dependencies {
  /** The model a chat without model settings searches for. */
  readonly defaultModel: Effect.Effect<string>;
}

/**
 * The agent's web searches, for the working chat of the session that asks.
 * Each search's budget and outcome are recorded to tune the depth defaults.
 */
export const make = Effect.fnUntraced(function* (deps: Dependencies) {
  const session = yield* SessionState;
  const capabilities = yield* CapabilitySettings;
  const webSearch = yield* WebSearch;
  const telemetry = yield* UsageTelemetry;

  // Web search is the slowest tool. Interrupting it, as stopping the turn does,
  // cancels its requests, and counts as unavailable from the provider it chose.
  const measured = Effect.fnUntraced(function* (query: WebSearchQuery, model: string) {
    const started = yield* Clock.currentTimeMillis;
    const record = (outcome: string, provider: string | undefined, resultCount: number) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.forkDetach(
          telemetry.webSearch({
            depth: query.depth,
            provider,
            outcome,
            duration: now - started,
            resultCount,
          }),
        ),
      );
    return yield* webSearch
      .search(query, model)
      .pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? record(exit.value.status, exit.value.provider, exit.value.sources.length)
            : Cause.hasInterruptsOnly(exit.cause)
              ? Effect.flatMap(webSearch.provider(model), (provider) =>
                  record('unavailable', provider, 0),
                )
              : record('failed', undefined, 0),
        ),
      );
  });

  const search = Effect.fnUntraced(function* (agentSession: string, query: WebSearchQuery) {
    yield* withinLimit({ ...query, agentSession });
    const chat = yield* agentChat(session, agentSession);
    yield* requireEnabled(
      yield* capabilities.enabled('tool:web_search'),
      'This knowledge source is disabled in Settings',
    );
    return yield* measured(query, chat.modelSettings?.model || (yield* deps.defaultModel));
  });

  return WebSearchPort.Service.of({
    search: Effect.fn('WebSearch.searchFromAgent')(function* (agentSession, query) {
      return yield* agentCall(search(agentSession, query));
    }),
  });
});

/** The agent's web searches, for chats without model settings on the default model. */
export const layer = Layer.effect(
  WebSearchPort.Service,
  Effect.gen(function* () {
    const context = yield* Effect.context<Settings | SessionState>();
    return yield* make({ defaultModel: Effect.provideContext(defaultModel, context) });
  }),
);
