// @effect-migrated
import { Effect, Layer } from 'effect';
import { CapabilitySettings } from '#/capabilities';
import { GameConnection } from '#/game';
import { HostOperationError } from '#/platform/errors';
import { SessionState } from '#/session';
import { SimulationCharacter } from './api.ts';
import { Simulator } from './simulator.ts';

const hostFailure = (cause: unknown) => new HostOperationError({ cause });

/** The logged-in character, read through the WoW transport while Character readings are on. */
export const layer = Layer.effect(
  SimulationCharacter,
  Effect.gen(function* () {
    const session = yield* SessionState;
    const capabilities = yield* CapabilitySettings;
    const connection = yield* GameConnection;
    return SimulationCharacter.of({
      read: Effect.fn('Server.readSimulationCharacter')(function* (chat: string) {
        const { activeTransport } = yield* session.get;
        if (!activeTransport || !(yield* capabilities.enabled('tool:query_character'))) {
          return yield* hostFailure(Error('Connect WoW and enable Character readings first.'));
        }
        return yield* connection
          .request({
            chat,
            session: activeTransport,
            operation: { kind: 'read', sections: ['character', 'talents', 'spells', 'gear'] },
          })
          .pipe(Effect.mapError(hostFailure));
      }),
    });
  }),
);

/** Records whether the local simulator is installed, as the Wowsims integration's availability. */
export const availabilityLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const available = yield* (yield* Simulator).available;
    yield* (yield* CapabilitySettings).setAvailability({
      'integration:wowsims': {
        available,
        status: available ? 'ready' : 'missing',
        reason: 'Experimental local mage engine, levels 1–60.',
      },
    });
  }),
);
