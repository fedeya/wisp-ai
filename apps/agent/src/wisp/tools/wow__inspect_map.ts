// @effect-migrated
import { defineTool, effectToolInput, enabledTool, runGame } from '@wisp/agent/tool';
import { mapInput } from '../../contract/game-inspection.ts';
export default enabledTool(
  'inspect_map',
  defineTool({
    deferred: true,
    description:
      'Reads current/parent maps, native user waypoint, specified UI map IDs, and optionally finds localized map names in the current world hierarchy. Use to verify map IDs/names before placing a destination. Map metadata does not provide NPC coordinates.',
    inputSchema: effectToolInput(mapInput, { layout: 'zod' }),
    label: { start: () => 'Reading maps', complete: () => 'Read maps' },
    execute: (args, ctx) => runGame((game) => game.readMap(ctx.session.id, args)),
  }),
);
