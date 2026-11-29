// @effect-migrated
import { Context, Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { refused } from '#/platform/errors';
import type { HostOperationError } from '#/platform/errors';

/** Reads the logged-in character a simulation runs on, through the WoW transport. */
export class SimulationCharacter extends Context.Service<
  SimulationCharacter,
  {
    /**
     * The character, talents, spells and gear, read for `chat`; fails until WoW
     * and character readings are on.
     */
    readonly read: (chat: string) => Effect.Effect<unknown, HostOperationError>;
  }
>()('@wisp/server/integrations/simulation/SimulationCharacter') {}

/** The Desktop API's simulator input: the character the game reports. */
export const simulatorHandlers = HttpApiBuilder.group(
  DesktopApi,
  'simulator',
  Effect.fnUntraced(function* (handlers) {
    const character = yield* SimulationCharacter;
    return handlers.handleAll({
      character: () => character.read('desktop-simulation').pipe(Effect.mapError(refused)),
    });
  }),
);
