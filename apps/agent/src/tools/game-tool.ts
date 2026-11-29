// @effect-migrated
import { Effect } from 'effect';
import { Service as Game } from '../contract/game.ts';
import type { CharacterSections, GameAction, ItemSourcesInput } from '../contract/game.ts';
import type { HostError } from '../contract/errors.ts';
import { hostToolError, toolDeadline } from './tool.ts';
import type { ToolContext } from './tool.ts';

export const readCharacter = (ctx: ToolContext, sections: CharacterSections, refresh?: boolean) =>
  runGame((game) => game.readCharacter(ctx.session.id, sections, refresh));

export const readItemSources = (ctx: ToolContext, input: ItemSourcesInput) =>
  runGame((game) => game.itemSources(ctx.session.id, input), 60_000);

export const runGameAction = (ctx: ToolContext, action: GameAction) =>
  runGame((game) => game.runGameAction(ctx.session.id, action));

/**
 * A call to the game for a tool: its failure is the model's to read, and a
 * call still running after `timeout` milliseconds fails with a message that
 * says the game did not answer.
 */
export const runGame = <A>(
  call: (game: Game['Service']) => Effect.Effect<A, HostError>,
  timeout = 35_000,
) =>
  Effect.flatMap(Game, call).pipe(
    Effect.mapError(hostToolError),
    toolDeadline('The game', timeout),
  );
