import { expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Deferred, Effect, Fiber, Layer } from 'effect';
import { routineEvents } from '@wisp/protocol/routines';
import { CapabilitySettings } from '#/capabilities';
import { initialSession, SessionState } from '#/session';
import { makeAgentAccess as makePanelsAccess, PanelRepository } from '#/panels';
import { makeAgentAccess as makeRoutinesAccess, RoutineRepository } from '#/routines';
import { newChat } from '#/chat';
import { sessionState } from '../session-fixture.ts';

const chat = (agentSession: string, proactive: boolean) => ({
  ...newChat(agentSession, 'addon'),
  status: 'working' as const,
  agentSession,
  characterKey: 'Realm-Name',
  proactive,
});
const chats = () =>
  sessionState({
    ...initialSession([chat('eve', false), chat('automatic', true)]),
    activeTransport: 'addon',
  });

const capabilities = Layer.mock(CapabilitySettings, {
  agentFile: '',
  enabled: () => Effect.succeed(true),
});

it.effect('routines read for anyone and change for the player only', () => {
  const mutate = vi.fn<RoutineRepository['Service']['mutate']>(() => Effect.succeed([]));
  return Effect.gen(function* () {
    const routines = yield* makeRoutinesAccess();
    expect(yield* routines.manage('automatic', { operation: 'catalog' })).toMatchObject({
      events: routineEvents,
      interval: { minimumSeconds: 60, onlineOnly: true },
    });
    const refused = yield* Effect.flip(
      routines.manage('automatic', { operation: 'remove', id: 'review' }),
    );
    expect(refused.cause).toEqual(
      Error('Automatic suggestions cannot change settings, memory, panels, macros or map markers'),
    );
    expect(mutate).not.toHaveBeenCalled();
    expect(yield* routines.manage('eve', { operation: 'remove', id: 'review' })).toEqual({
      routines: [],
    });
    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      'Realm-Name',
      { operation: 'remove', id: 'review' },
      'eve',
    );
  }).pipe(
    Effect.scoped,
    Effect.provide([
      Layer.succeed(SessionState, chats()),
      capabilities,
      Layer.mock(RoutineRepository, { mutate, list: () => Effect.succeed([]) }),
    ]),
  );
});

it.effect('panels save for the player only and list without their content', () => {
  const panel = {
    id: 'goal',
    title: 'Goal',
    ui: [],
    references: {},
    bindings: [],
    characterKey: 'Realm-Name',
    updatedAt: 1,
  };
  const mutate = vi.fn<PanelRepository['Service']['mutate']>(() => Effect.succeed([panel]));
  return Effect.gen(function* () {
    const panels = yield* makePanelsAccess();
    expect(yield* panels.manage('automatic', { operation: 'list' })).toEqual({
      panels: [{ id: 'goal', title: 'Goal', bindings: [], updatedAt: 1 }],
    });
    const refused = yield* Effect.flip(
      panels.manage('automatic', { operation: 'remove', id: 'goal' }),
    );
    expect(refused.cause).toEqual(
      Error('Automatic suggestions cannot change settings, memory, panels, macros or map markers'),
    );
    expect(yield* panels.manage('eve', { operation: 'get', id: 'goal' })).toEqual({ panel });
    expect(yield* panels.manage('eve', { operation: 'remove', id: 'goal' })).toEqual({
      panels: [panel],
    });
    expect(mutate).toHaveBeenCalledOnce();
  }).pipe(
    Effect.scoped,
    Effect.provide([
      Layer.succeed(SessionState, chats()),
      capabilities,
      Layer.mock(PanelRepository, { mutate, list: () => Effect.succeed([panel]) }),
    ]),
  );
});

it.effect('stopping a turn lets a routine change it started finish, and starts no new one', () => {
  const release = Deferred.makeUnsafe<void>();
  const started = Deferred.makeUnsafe<void>();
  const saved: string[] = [];
  const mutate = vi.fn<RoutineRepository['Service']['mutate']>((_key, input) =>
    Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(Effect.sync(() => void saved.push(input.operation))),
      Effect.as([]),
    ),
  );
  const session = chats();
  return Effect.gen(function* () {
    const routines = yield* makeRoutinesAccess();
    // The turn's tool call, which stopping the turn interrupts.
    const call = yield* Effect.forkChild(
      routines.manage('eve', { operation: 'remove', id: 'review' }),
    );
    yield* Deferred.await(started);
    yield* Fiber.interrupt(call);
    yield* session.updateChat('eve', (chat) => ({ ...chat, status: 'cancelled' }));
    yield* Deferred.succeed(release, undefined);
    yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => saved.length > 0, times: 100 }));
    expect(saved).toEqual(['remove']);
    // A call after the turn stopped is refused before it reaches the routines.
    const refused = yield* Effect.flip(
      routines.manage('eve', { operation: 'remove', id: 'other' }),
    );
    expect(refused.cause).toEqual(Error('No active connection for this character'));
    expect(mutate).toHaveBeenCalledOnce();
  }).pipe(
    Effect.scoped,
    Effect.provide([
      Layer.succeed(SessionState, session),
      capabilities,
      Layer.mock(RoutineRepository, { mutate, list: () => Effect.succeed([]) }),
    ]),
  );
});
