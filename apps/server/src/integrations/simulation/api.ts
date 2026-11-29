// @effect-migrated
import { Context, Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { refused } from '#/platform/errors';
import type { HostOperationError } from '#/platform/errors';

/**
 * Reads the logged-in character for the simulator, as the composition root
 * still does through the WoW transport.
 */
export class SimulationCharacter extends Context.Service<
  SimulationCharacter,
  {
    /** The character, talents, spells and gear; fails until WoW and character readings are on. */
    readonly read: Effect.Effect<unknown, HostOperationError>;
  }
>()('@wisp/server/integrations/simulation/SimulationCharacter') {}

/** The Desktop API's simulator input: the character the game reports. */
export const simulatorHandlers = HttpApiBuilder.group(
  DesktopApi,
  'simulator',
  Effect.fnUntraced(function* (handlers) {
    const character = yield* SimulationCharacter;
    return handlers.handleAll({
      character: () => character.read.pipe(Effect.mapError(refused)),
    });
  }),
);
