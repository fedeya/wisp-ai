// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { McpManager } from '@wisp/agent/mcp';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { refused } from '#/platform/errors';
import { McpCapabilities } from './mcp-capabilities.ts';

/**
 * The Desktop API's MCP servers: testing, saving and removing one, and the
 * capability switches, which start and stop the servers they name. The new
 * catalog and switches reach the addon through `CapabilitySettings.changes`.
 */
export const mcpHandlers = HttpApiBuilder.group(
  DesktopApi,
  'mcps',
  Effect.fnUntraced(function* (handlers) {
    const mcpManager = yield* McpManager.Service;
    const mcpCapabilities = yield* McpCapabilities;
    return handlers.handleAll({
      setCapability: ({ payload: { id, enabled } }) =>
        mcpCapabilities
          .setCapability(id, enabled)
          .pipe(Effect.as({ ok: true } as const), Effect.mapError(refused)),
      test: ({ payload }) => mcpManager.test(payload).pipe(Effect.mapError(refused)),
      save: ({ payload }) =>
        Effect.gen(function* () {
          const tested = yield* mcpManager.save(payload);
          yield* mcpCapabilities.refreshCatalog;
          // Waits for the servers too: the catalog change may have started switching
          // the server as its previous switch said.
          yield* mcpCapabilities.setCapability(
            'mcp:' + payload.server.name,
            payload.server.enabled,
          );
          return tested;
        }).pipe(Effect.mapError(refused)),
      remove: ({ payload }) =>
        Effect.gen(function* () {
          yield* mcpManager.remove(payload.name);
          yield* mcpCapabilities.refreshCatalog;
          return { ok: true } as const;
        }).pipe(Effect.mapError(refused)),
    });
  }),
);
