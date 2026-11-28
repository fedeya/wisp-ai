// @effect-migrated
import { defineTool, effectToolInput } from '@wisp/agent/tool';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { enabledTool } from '@wisp/agent/enabled-tool';
import { runGame } from '../../tools/game-tool.ts';
import { itemPricesInput } from '../../contract/game-inspection.ts';
export default enabledTool(
  'get_item_prices',
  defineTool({
    deferred: true,
    description:
      'Read last-seen unit prices in copper for up to 20 verified item IDs through Auctionator public API on the current realm. Includes age in whole days when known; missing price or age is unknown, never zero. Cache reads work without the auction house open. Does not scan, search, buy or post auctions. For live already-loaded listings use wow__inspect_auctions; Everloot history is complementary, not this local cache.',
    inputSchema: effectToolInput(itemPricesInput, {
      parseOptions: rejectUnknownKeys,
      layout: 'zod',
    }),
    label: {
      start: () => 'Reading cached auction prices',
      complete: () => 'Read cached auction prices',
    },
    execute: (args, ctx) => runGame((game) => game.readItemPrices(ctx.session.id, args)),
  }),
);
