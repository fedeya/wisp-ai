// @effect-migrated
import { Effect } from 'effect';
import { defineTool, effectToolInput, hostDeadline, hostToolError } from '@wisp/agent/tool';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import * as Database from '../../contract/database.ts';
import { enabledTool } from '@wisp/agent/enabled-tool';

export default enabledTool(
  'get_database_entity',
  defineTool({
    deferred: false,
    description:
      'Get a verified Forever item, spell, quest, NPC or zone from the primary TheWoWDB catalog. Use IDs verified by search or user/game references. Returns structured facts, source links, attribution and build. Does not prove the character owns/knows/completed anything. Resolve native map IDs separately with wow__inspect_map.',
    inputSchema: effectToolInput(Database.databaseEntity, {
      parseOptions: rejectUnknownKeys,
      layout: 'zod',
    }),
    label: {
      start: ({ kind }) => 'Reading Forever ' + kind + ' data',
      complete: ({ kind }) => 'Read Forever ' + kind + ' data',
    },
    execute: (args, ctx) =>
      Effect.flatMap(Database.Service, (database) =>
        database.query(ctx.session.id, { operation: 'get', ...args }),
      ).pipe(hostDeadline(35_000), Effect.mapError(hostToolError)),
  }),
);
