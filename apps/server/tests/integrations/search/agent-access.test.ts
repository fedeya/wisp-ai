import { expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Effect, Fiber, Layer, Queue, Schema } from 'effect';
import { searchBudget, wowheadQuery } from '@wisp/protocol/search';
import { CapabilitySettings } from '#/capabilities';
import { WebSearch, makeAgentAccess } from '#/integrations/search';
import { initialSession, SessionState } from '#/session';
import { UsageTelemetry } from '#/telemetry';
import type { WebSearchTelemetry } from '#/telemetry';
import { newChat } from '../../../src/chat/chat-lifecycle.ts';
import { sessionState } from '../../session-fixture.ts';

const query = Schema.decodeUnknownSync(wowheadQuery);
/** A recorded search without its duration, which only has to be a number. */
const timed = ({ duration, ...search }: WebSearchTelemetry) => {
  expect(duration).toBeTypeOf('number');
  return search;
};

it.effect('web search reports its depth, provider and outcome without the query', () => {
  const chat = { ...newChat('chat', 'addon'), status: 'working' as const, agentSession: 'eve' };
  const session = sessionState({ ...initialSession([chat]), activeTransport: 'addon' });
  const search = vi
    .fn<WebSearch['Service']['search']>()
    .mockReturnValueOnce(
      Effect.succeed({
        status: 'available',
        source: 'Web',
        version: 'unspecified',
        provider: 'Exa',
        budget: searchBudget(query({ query: 'private query', depth: 'deep' })),
        query: 'private query',
        sources: [
          { url: 'https://example.com/a', title: 'A', excerpt: 'a' },
          { url: 'https://example.com/b', title: 'B', excerpt: 'b' },
        ],
        note: 'Found.',
      }),
    )
    .mockReturnValueOnce(Effect.die(Error('Private provider failure')))
    .mockReturnValueOnce(Effect.never);
  return Effect.gen(function* () {
    const recorded = yield* Queue.unbounded<WebSearchTelemetry>();
    const access = yield* makeAgentAccess({ defaultModel: Effect.succeed('model') }).pipe(
      Effect.provide(
        Layer.mock(UsageTelemetry, {
          webSearch: (search) => Effect.asVoid(Queue.offer(recorded, search)),
        }),
      ),
    );
    expect(
      yield* access.search('eve', query({ query: 'private query', depth: 'deep' })),
    ).toMatchObject({ status: 'available' });
    expect(search).toHaveBeenLastCalledWith(expect.anything(), 'model');
    expect(timed(yield* Queue.take(recorded))).toEqual({
      depth: 'deep',
      provider: 'Exa',
      outcome: 'available',
      resultCount: 2,
    });
    const failed = yield* Effect.flip(access.search('eve', query({ query: 'private query' })));
    expect(failed.cause).toEqual(Error('Private provider failure'));
    expect(timed(yield* Queue.take(recorded))).toEqual({
      depth: 'standard',
      provider: undefined,
      outcome: 'failed',
      resultCount: 0,
    });
    // Stopping the turn cancels the search, which counts as unavailable from its provider.
    const cancelled = yield* access
      .search('eve', query({ query: 'private query', depth: 'quick' }))
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(cancelled);
    const last = yield* Queue.take(recorded);
    expect(timed(last)).toEqual({
      depth: 'quick',
      provider: 'Exa',
      outcome: 'unavailable',
      resultCount: 0,
    });
    expect(JSON.stringify(last)).not.toContain('private');
  }).pipe(
    Effect.provide([
      Layer.succeed(SessionState, session),
      Layer.mock(CapabilitySettings, { agentFile: '', enabled: () => Effect.succeed(true) }),
      Layer.mock(WebSearch, { search, provider: () => Effect.succeed('Exa') }),
    ]),
  );
});
