// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { Service as McpManager } from '@wisp/agent/mcp-manager';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { CapabilitySettings } from '#/capabilities';
import { refused } from '../../errors.ts';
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
    const mcpManager = yield* McpManager;
    const mcpCapabilities = yield* McpCapabilities;
    const capabilitySettings = yield* CapabilitySettings;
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
          yield* capabilitySettings.set('mcp:' + payload.server.name, payload.server.enabled);
          return tested;
        }).pipe(Effect.mapError(refused)),
      remove: ({ payload }) =>
        Effect.gen(function* () {
          yield* mcpManager.remove(payload.name);
          yield* mcpCapabilities.refreshCatalog;
          yield* capabilitySettings.publish;
          return { ok: true } as const;
        }).pipe(Effect.mapError(refused)),
    });
  }),
);
