// @effect-migrated
import { Effect } from 'effect';
import { defineTool, effectToolInput, enabledTool } from '@wisp/agent/tool';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { databaseEntity } from '../../integrations/thewowdb/request.ts';
import * as TheWoWDB from '../../integrations/thewowdb/thewowdb.ts';

export default enabledTool(
  'get_database_entity',
  defineTool({
    deferred: false,
    description:
      'Get a verified Forever item, spell, quest, NPC or zone from the primary TheWoWDB catalog. Use IDs verified by search or user/game references. Returns structured facts, source links, attribution and build. Does not prove the character owns/knows/completed anything. Resolve native map IDs separately with wow__inspect_map.',
    inputSchema: effectToolInput(databaseEntity, {
      parseOptions: rejectUnknownKeys,
      layout: 'zod',
    }),
    label: {
      start: ({ kind }) => 'Reading Forever ' + kind + ' data',
      complete: ({ kind }) => 'Read Forever ' + kind + ' data',
    },
    // The catalog answers its own failures, and times out its request after 20 seconds.
    execute: (args) =>
      Effect.flatMap(TheWoWDB.Service, (database) => database.query({ operation: 'get', ...args })),
  }),
);
