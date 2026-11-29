// @effect-migrated
import { defineTool, effectToolInput, enabledTool, runGame } from '@wisp/agent/tool';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { NoArgsStrict } from '../../contract/tool-inputs.ts';

export default enabledTool(
  'inspect_hearthstone',
  defineTool({
    deferred: true,
    description:
      'Read the character’s current Hearthstone bind location by name. For the standard Hearthstone’s cooldown, use wow__inspect_reference with kind=item, id=6948, includeCooldown=true.',
    inputSchema: effectToolInput(NoArgsStrict, { parseOptions: rejectUnknownKeys, layout: 'zod' }),
    label: { start: () => 'Reading Hearthstone bind', complete: () => 'Read Hearthstone bind' },
    execute: (args, ctx) => runGame((game) => game.readHearthstone(ctx.session.id, args)),
  }),
);
