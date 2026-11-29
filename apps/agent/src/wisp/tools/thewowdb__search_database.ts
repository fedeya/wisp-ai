// @effect-migrated
import { Effect } from 'effect';
import { defineTool, effectToolInput, hostDeadline, hostToolError } from '@wisp/agent/tool';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import * as Database from '../../contract/database.ts';
import { enabledTool } from '@wisp/agent/enabled-tool';

export default enabledTool(
  'search_database',
  defineTool({
    deferred: false,
    description:
      'Primary external catalog: search TheWoWDB for Forever items, spells, quests, NPCs or zones by name. Version is fixed to Forever by Wisp. Search first to resolve IDs, then thewowdb__get_database_entity for details. Preserve attribution, source links and build; missing results are missing coverage, not proof of absence.',
    inputSchema: effectToolInput(Database.databaseSearch, {
      parseOptions: rejectUnknownKeys,
      layout: 'zod',
    }),
    label: {
      start: ({ kind }) => 'Searching Forever ' + kind + ' database',
      complete: ({ kind }) => 'Searched Forever ' + kind + ' database',
    },
    execute: (args, ctx) =>
      Effect.flatMap(Database.Service, (database) =>
        database.query(ctx.session.id, { operation: 'search', ...args }),
      ).pipe(hostDeadline(35_000), Effect.mapError(hostToolError)),
  }),
);
