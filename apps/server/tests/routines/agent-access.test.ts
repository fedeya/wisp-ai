import { expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Effect, Layer } from 'effect';
import { routineEvents } from '@wisp/protocol/routines';
import { CapabilitySettings } from '#/capabilities';
import { initialSession, SessionState } from '#/session';
import * as PanelsAccess from '../../src/panels/agent-access.ts';
import { PanelRepository } from '../../src/panels/repo.ts';
import * as RoutinesAccess from '../../src/routines/agent-access.ts';
import { RoutineRepository } from '../../src/routines/repo.ts';
import { newChat } from '../../src/chat/chat-lifecycle.ts';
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

it.effect('routines read for anyone, change for the player only, and refresh the snapshot', () => {
  const mutate = vi.fn<RoutineRepository['Service']['mutate']>(() => Effect.succeed([]));
  const invalidate = vi.fn<() => void>();
  return Effect.gen(function* () {
    const routines = yield* RoutinesAccess.make({ invalidate: Effect.sync(invalidate) });
    expect(yield* routines.manage('automatic', { operation: 'catalog' })).toMatchObject({
      events: routineEvents,
      interval: { minimumSeconds: 60, onlineOnly: true },
    });
    expect(invalidate).toHaveBeenCalledOnce();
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
    expect(invalidate).toHaveBeenCalledTimes(2);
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
    const panels = yield* PanelsAccess.make({ invalidate: Effect.void });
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
