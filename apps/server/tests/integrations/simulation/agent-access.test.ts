import { expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Effect, Layer, Schema } from 'effect';
import { simulationInput } from '@wisp/agent/contract/simulation';
import { CapabilitySettings } from '#/capabilities';
import { initialSession, SessionState } from '#/session';
import * as SimulationAccess from '../../../src/integrations/simulation/agent-access.ts';
import { Simulator } from '../../../src/integrations/simulation/simulator.ts';
import { newChat } from '../../../src/chat/chat-lifecycle.ts';
import { sessionState } from '../../session-fixture.ts';

const decode = Schema.decodeUnknownSync(simulationInput);

it.effect(
  'simulations skip game reads and transport freshness for hypothetical requests only',
  () => {
    const chat = {
      ...newChat('sim', 'old-addon'),
      status: 'working' as const,
      agentSession: 'eve',
    };
    const session = sessionState({ ...initialSession([chat]), activeTransport: 'new-addon' });
    const readCharacter = vi.fn<(chat: string) => Effect.Effect<unknown>>(() =>
      Effect.succeed({ sections: {} }),
    );
    const run = vi.fn<Simulator['Service']['run']>(() =>
      Effect.succeed({ status: 'unavailable', error: 'Not simulated in this test.' }),
    );
    let enabled = true;
    return Effect.gen(function* () {
      const simulation = yield* SimulationAccess.make({ readCharacter });
      const simulate = (input: unknown) => simulation.simulate('eve', decode(input));
      const refusal = (input: unknown) =>
        Effect.flip(simulate(input)).pipe(Effect.map(({ cause }) => cause));

      // A native request may be larger than the 32 KiB other tool calls are held to.
      const nativeRequest = { raid: {}, padding: 'x'.repeat(33_000) };
      yield* simulate({ nativeRequest });
      expect(run).toHaveBeenLastCalledWith(undefined, expect.objectContaining({ nativeRequest }));
      expect(yield* refusal({ nativeRequest: { padding: 'x'.repeat(1024 * 1024) } })).toEqual(
        Error('Request is too large'),
      );
      const hypothetical = {
        character: { class: 'MAGE', level: 14, raceToken: 'Human' },
        includeCurrentEquipment: false,
        equipmentSets: [{ label: 'Naked', base: 'empty', replacements: [] }],
        plans: [{ label: 'Idle', priority: [] }],
      };
      yield* simulate(hypothetical);
      expect(readCharacter).not.toHaveBeenCalled();
      expect(yield* refusal({ plans: hypothetical.plans })).toEqual(
        Error('No active connection for this character'),
      );
      expect(readCharacter).not.toHaveBeenCalled();
      yield* session.update((state) => ({ ...state, activeTransport: 'old-addon' }));
      yield* simulate({ plans: hypothetical.plans });
      expect(readCharacter).toHaveBeenCalledExactlyOnceWith(chat.id);
      enabled = false;
      expect(yield* refusal({ nativeRequest })).toEqual(
        Error('DPS simulation is disabled or not allowed for automatic suggestions.'),
      );
      expect(run).toHaveBeenCalledTimes(3);
    }).pipe(
      Effect.provide([
        Layer.succeed(SessionState, session),
        Layer.mock(CapabilitySettings, {
          agentFile: '',
          enabled: () => Effect.sync(() => enabled),
        }),
        Layer.succeed(
          Simulator,
          Simulator.of({
            prepare: () => Effect.die('Agent simulations do not prepare requests.'),
            run,
            available: Effect.succeed(true),
          }),
        ),
      ]),
    );
  },
);
