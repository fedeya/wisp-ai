// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import * as McpManager from '@wisp/agent/mcp-manager';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { CapabilitySettings } from '#/capabilities';
import { refused } from '../../errors.ts';
import { SnapshotPublisher } from '../../game/snapshot-publisher.ts';
import { McpCapabilities } from './mcp-capabilities.ts';

/** The Desktop API's MCP servers: testing, saving and removing one. */
export const desktopHandlers = HttpApiBuilder.group(
  DesktopApi,
  'mcps',
  Effect.fnUntraced(function* (handlers) {
    const mcpManager = yield* McpManager.Service;
    const mcpCapabilities = yield* McpCapabilities;
    const capabilitySettings = yield* CapabilitySettings;
    const snapshot = yield* SnapshotPublisher;
    return handlers.handleAll({
      test: ({ payload }) => mcpManager.test(payload).pipe(Effect.mapError(refused)),
      save: ({ payload }) =>
        Effect.gen(function* () {
          const tested = yield* mcpManager.save(payload);
          yield* mcpCapabilities.refreshCatalog;
          yield* capabilitySettings.set('mcp:' + payload.server.name, payload.server.enabled);
          yield* snapshot.invalidate;
          return tested;
        }).pipe(Effect.mapError(refused)),
      remove: ({ payload }) =>
        Effect.gen(function* () {
          yield* mcpManager.remove(payload.name);
          yield* mcpCapabilities.refreshCatalog;
          yield* capabilitySettings.publish;
          yield* snapshot.invalidate;
          return { ok: true } as const;
        }).pipe(Effect.mapError(refused)),
    });
  }),
);
