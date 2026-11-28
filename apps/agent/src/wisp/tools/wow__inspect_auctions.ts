// @effect-migrated
import { defineTool, effectToolInput } from '@wisp/agent/tool';
import { auctionInput } from '../../contract/game-inspection.ts';
import { runGame } from '../../tools/game-tool.ts';
import { enabledTool } from '@wisp/agent/enabled-tool';
export default enabledTool(
  'inspect_auctions',
  defineTool({
    deferred: true,
    description:
      'Reads existing auction results already loaded while the auction house is open. Optional item ID filters that partial result set; it does not search or scan. All prices are copper. Does not bid, buy, post or cancel. For realm market values/history outside the AH use Everloot market_value/auction_history with freshness and coverage checks.',
    inputSchema: effectToolInput(auctionInput, { layout: 'zod' }),
    label: { start: () => 'Reading auction results', complete: () => 'Read auction results' },
    execute: (args, ctx) => runGame((game) => game.readAuctions(ctx.session.id, args)),
  }),
);
