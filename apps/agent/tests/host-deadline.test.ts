import { expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { searchBudget } from '@wisp/protocol/search';
import * as Panels from '../src/contract/panels.ts';
import * as WebSearch from '../src/contract/web-search.ts';
import managePanel from '../src/wisp/tools/wisp__manage_panel.ts';
import webSearch from '../src/wisp/tools/web__web_search.ts';

const context = { session: { id: 'session' }, callId: 'call' };

it.effect('a host port past its deadline says which port did not answer', () =>
  Effect.gen(function* () {
    const asked = yield* Deferred.make<void>();
    const never = Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));
    const call = yield* managePanel
      .execute({ operation: 'list' }, context)
      .pipe(
        Effect.provideService(Panels.Service, Panels.Service.of({ manage: () => never })),
        Effect.flip,
        Effect.forkChild,
      );
    yield* Deferred.await(asked);
    yield* TestClock.adjust('34 seconds');
    expect(call.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust('1 second');
    expect(yield* Fiber.join(call)).toMatchObject({
      _tag: 'ToolError',
      message: "Wisp's panels did not answer within 35 seconds.",
    });
  }),
);

it.effect('a web search past its budget says so in its own seconds', () =>
  Effect.gen(function* () {
    const search = { query: 'Thunderfury', depth: 'quick' as const, queries: [] };
    const asked = yield* Deferred.make<void>();
    const never = Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));
    const call = yield* webSearch
      .execute(search, context)
      .pipe(
        Effect.provideService(WebSearch.Service, WebSearch.Service.of({ search: () => never })),
        Effect.flip,
        Effect.forkChild,
      );
    yield* Deferred.await(asked);
    yield* TestClock.adjust('10 minutes');
    const failure = yield* Fiber.join(call);
    expect(failure.message).toBe(
      'Web search did not answer within ' +
        (searchBudget(search).timeoutSeconds + 15) +
        ' seconds.',
    );
  }),
);
