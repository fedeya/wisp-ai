// @effect-migrated
import { defineTool, effectToolInput } from '@wisp/agent/tool';
import { progressionInput } from '../../contract/game-inspection.ts';
import { runGame } from '../../tools/game-tool.ts';
import { enabledTool } from '@wisp/agent/enabled-tool';
export default enabledTool(
  'query_progression',
  defineTool({
    deferred: true,
    description:
      'Reads active quests, completion flags for up to 40 verified quest IDs and reputations for specified faction IDs. Reuse IDs from the user or fresh quest log; resolve missing chain details with an available quest database only when needed. Not completed does not imply currently available or prerequisite-free.',
    inputSchema: effectToolInput(progressionInput, { layout: 'zod' }),
    label: { start: () => 'Reading progression', complete: () => 'Read progression' },
    execute: (args, ctx) => runGame((game) => game.readProgression(ctx.session.id, args)),
  }),
);
