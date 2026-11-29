// @effect-migrated
import { defineTool, effectToolInput, runGame, enabledTool } from '@wisp/agent/tool';
import { NoArgs } from '../../contract/tool-inputs.ts';
export default enabledTool(
  'query_resources',
  defineTool({
    deferred: true,
    description:
      'Reads current money in copper, bag items/free slots and skill/profession ranks. Used to check affordability, materials and profession plans. Collapsed skill headers may hide entries; missing API/data is not zero.',
    inputSchema: effectToolInput(NoArgs, { layout: 'zod' }),
    label: { start: () => 'Reading resources', complete: () => 'Read resources' },
    execute: (args, ctx) => runGame((game) => game.readResources(ctx.session.id, args)),
  }),
);
