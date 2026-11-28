// @effect-migrated
import { Predicate } from 'effect';
import { defineTool, effectToolInput } from '@wisp/agent/tool';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { enabledTool } from '@wisp/agent/enabled-tool';
import { runGame } from '../../tools/game-tool.ts';
import { questInput } from '../../contract/game-inspection.ts';

// A field of a value of any shape, or undefined.
const field = (value: unknown, key: string) =>
  Predicate.hasProperty(value, key) ? value[key] : undefined;

export default enabledTool(
  'get_quest',
  defineTool({
    deferred: false,
    description:
      'Read a verified quest ID from installed QuestieDB Forever when details missing from the live quest log are needed: objectives, starters/finishers, level and race/class requirements, prerequisites and exclusions. For a simple next-quest recommendation, use the fresh quest log first. Sparse positional tuples are JSON objects with numeric-string keys; missing positions remain unknown. Static database data does not prove that the quest is currently offered or available to this character. Use wow__query_progression for fresh completion/progression. Resolve NPC and object objective IDs with the corresponding Questie location tools; never invent drop rates or coordinates.',
    inputSchema: effectToolInput(questInput, { parseOptions: rejectUnknownKeys, layout: 'zod' }),
    label: {
      start: ({ questId }) => `Reading details for quest #${questId}`,
      // Any output: an eval's fixture answers in its own shape.
      complete: ({ questId }, output: unknown) => {
        const quest = field(output, 'data');
        if (field(quest, 'status') !== 'available') {
          return `Looked up quest #${questId}`;
        }
        const name = [
          field(field(quest, 'reference'), 'label'),
          field(field(quest, 'data'), 'name'),
        ]
          .find((label): label is string => typeof label === 'string' && !!label.trim())
          ?.trim();
        return name ? `Read quest details for “${name}”` : `Read details for quest #${questId}`;
      },
    },
    execute: (args, ctx) => runGame((game) => game.readQuestieQuest(ctx.session.id, args)),
  }),
);
