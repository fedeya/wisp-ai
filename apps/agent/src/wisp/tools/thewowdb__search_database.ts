// @effect-migrated
import { Effect } from 'effect';
import { defineTool, effectToolInput, enabledTool } from '@wisp/agent/tool';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { databaseSearch } from '../../integrations/thewowdb/request.ts';
import * as TheWoWDB from '../../integrations/thewowdb/thewowdb.ts';

export default enabledTool(
  'search_database',
  defineTool({
    deferred: false,
    description:
      'Primary external catalog: search TheWoWDB for Forever items, spells, quests, NPCs or zones by name. Version is fixed to Forever by Wisp. Search first to resolve IDs, then thewowdb__get_database_entity for details. Preserve attribution, source links and build; missing results are missing coverage, not proof of absence.',
    inputSchema: effectToolInput(databaseSearch, {
      parseOptions: rejectUnknownKeys,
      layout: 'zod',
    }),
    label: {
      start: ({ kind }) => 'Searching Forever ' + kind + ' database',
      complete: ({ kind }) => 'Searched Forever ' + kind + ' database',
    },
    // The catalog answers its own failures, and times out its request after 20 seconds.
    execute: (args) =>
      Effect.flatMap(TheWoWDB.Service, (database) =>
        database.query({ operation: 'search', ...args }),
      ),
  }),
);
