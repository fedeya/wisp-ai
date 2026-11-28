import { expect, it } from '@effect/vitest';
import { afterEach, vi } from 'vitest';
import { Deferred, Effect, Exit, Fiber } from 'effect';
import { agentRPC } from '../src/host/agent-rpc.ts';
import { rpcRequests } from '../src/contract/agent-rpc.ts';
afterEach(() => vi.unstubAllGlobals());
it('strict domain schemas accept their RPC session envelope without accepting unrelated fields', () => {
  const search = {
    agentSession: 'session',
    operation: 'search',
    kind: 'spell',
    query: 'Frost Nova',
  };
  expect(rpcRequests.database.parse(search).agentSession).toBe('session');
  expect(
    rpcRequests.database.parse({
      agentSession: 'session',
      operation: 'get',
      kind: 'spell',
      id: 122,
    }).operation,
  ).toBe('get');
  expect(rpcRequests.wowhead.parse({ agentSession: 'session', query: 'Mage guide' }).query).toBe(
    'Mage guide',
  );
  expect(
    rpcRequests.simulate.parse({
      agentSession: 'session',
      plans: [{ label: 'Test', priority: [{ spellId: 116 }] }],
    }).iterations,
  ).toBe(500);
  expect(() => rpcRequests.database.parse({ ...search, arbitraryCode: 'bad' })).toThrow();
});

it.effect('RPC validates requests and responses instead of trusting JSON casts', () =>
  Effect.gen(function* () {
    const fetch = vi.fn(async () => Response.json({ title: 42 }));
    vi.stubGlobal('fetch', fetch);
    expect(
      yield* Effect.flip(agentRPC('title', { agentSession: 'session', title: 'Plan' })),
    ).toMatchObject({ _tag: 'HostError' });
    expect(
      yield* Effect.flip(agentRPC('title', { agentSession: '', title: 'Plan' })),
    ).toMatchObject({ _tag: 'HostError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  }),
);

it.effect('RPC failures carry the bridge’s error text', () =>
  Effect.gen(function* () {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('No active connection for this character', { status: 409 })),
    );
    const failure = yield* Effect.flip(
      agentRPC('title', { agentSession: 'session', title: 'Plan' }),
    );
    expect(failure.cause).toMatchObject({ message: 'No active connection for this character' });
  }),
);

it.effect('interrupting an RPC aborts its request', () =>
  Effect.gen(function* () {
    const requested = yield* Deferred.make<AbortSignal>();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: unknown, init: RequestInit) =>
          new Promise<Response>((_, reject) => {
            const signal = init.signal;
            if (signal) {
              Deferred.doneUnsafe(requested, Exit.succeed(signal));
              signal.addEventListener('abort', () => reject(signal.reason));
            } else {
              reject(new Error('Missing signal'));
            }
          }),
      ),
    );
    const fiber = yield* Effect.forkChild(
      agentRPC('title', { agentSession: 'session', title: 'Plan' }),
    );
    const signal = yield* Deferred.await(requested);
    expect(signal.aborted).toBe(false);
    yield* Fiber.interrupt(fiber);
    expect(signal.aborted).toBe(true);
  }),
);

it.effect('search budgets survive the RPC envelope and reject out-of-bound overrides', () =>
  Effect.gen(function* () {
    const payload = {
      agentSession: 'test',
      query: 'Availability',
      depth: 'deep' as const,
      maxResults: 8,
      maxQueries: 4,
      timeoutSeconds: 120,
      excerptCharacters: 6000,
      queries: ['Alternate route'],
    };
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual(payload);
      return Response.json({ status: 'available', sources: [] });
    });
    vi.stubGlobal('fetch', fetcher);
    yield* agentRPC('wowhead', payload);
    for (const invalid of [
      { maxResults: 13 },
      { timeoutSeconds: 181 },
      { maxQueries: 7 },
      { excerptCharacters: 12001 },
      { depth: 'unlimited' },
      { maxResults: 0 },
    ]) {
      expect(() => rpcRequests.wowhead.parse({ ...payload, ...invalid })).toThrow();
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  }),
);
