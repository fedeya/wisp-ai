// @effect-migrated
import { defaultCapabilities, type Capability } from '@wisp/protocol/capabilities';
import { Context, Effect, Layer, Stream } from 'effect';
import { CapabilitySettings } from '#/capabilities';
import { errorMessage } from '#/platform/errors';
import { McpManager } from '@wisp/agent/mcp';
import type { SavedServer } from '@wisp/agent/contract/mcp-storage';

/**
 * The built-in capabilities plus one entry per MCP server and its tools.
 * Server URLs are shown without credentials, query or fragment.
 */
export function mcpCapabilityCatalog(
  servers: readonly SavedServer[],
  bundled: McpManager.Interface['bundled'] = [],
): Capability[] {
  const catalog = [
    ...defaultCapabilities(),
    ...bundled.flatMap(({ capabilities }) => capabilities),
  ];
  for (const server of servers) {
    const url = server.url ? new URL(server.url) : undefined;
    if (url) {
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
    }
    catalog.push({
      id: 'mcp:' + server.name,
      kind: 'mcp',
      name: server.name,
      group: 'integrations',
      defaultEnabled: server.enabled,
      description:
        (server.description || server.name) + ' - ' + (url?.toString() || 'Local stdio server'),
    });
    for (const tool of server.tools || []) {
      catalog.push({
        id: 'mcp_tool:' + server.name + ':' + tool.name,
        name: tool.name,
        group: 'integrations',
        parent: 'mcp:' + server.name,
        description: (tool.description || tool.name).slice(0, 500),
      });
    }
  }
  return catalog;
}

/** Keeps capability settings and the MCP servers they switch on and off in step. */
export function createMcpCapabilities(
  mcpManager: Pick<McpManager.Interface, 'list' | 'setEnabled' | 'disconnect' | 'bundled'>,
  capabilitySettings: Pick<CapabilitySettings['Service'], 'configured' | 'setCatalog'>,
) {
  return {
    /** Rebuild the capability catalog after the MCP server list changed. */
    refreshCatalog: Effect.suspend(() => mcpManager.list()).pipe(
      Effect.flatMap((servers) =>
        capabilitySettings.setCatalog(mcpCapabilityCatalog(servers, mcpManager.bundled)),
      ),
    ),
    /**
     * Starts or stops each MCP server as its saved capability switch says: a
     * custom server is switched in `mcp.json`, and a bundled one that is off
     * loses its connection. Stops at the first server that cannot be switched.
     */
    applySavedSettings: Effect.fn('McpCapabilities.applySavedSettings')(function* () {
      for (const server of yield* mcpManager.list()) {
        yield* mcpManager.setEnabled(
          server.name,
          yield* capabilitySettings.configured('mcp:' + server.name),
        );
      }
      for (const { definition } of mcpManager.bundled) {
        if (!(yield* capabilitySettings.configured('mcp:' + definition.name))) {
          yield* mcpManager.disconnect(definition.name);
        }
      }
    }),
  };
}

/** The MCP servers' capabilities as `createMcpCapabilities` keeps them. */
export class McpCapabilities extends Context.Service<
  McpCapabilities,
  ReturnType<typeof createMcpCapabilities>
>()('@wisp/server/integrations/mcp/McpCapabilities') {}

/**
 * Loads the saved MCP servers, lists them and their tools as capabilities,
 * switches each on or off as its saved setting says, and publishes the
 * capabilities to the agent. Until the scope closes, each change of the
 * capabilities, such as a switch the player saved, switches the servers again;
 * a server that cannot be switched is logged and tried again with the next
 * change.
 */
export const layer = Layer.effect(
  McpCapabilities,
  Effect.gen(function* () {
    const manager = yield* McpManager.Service;
    const settings = yield* CapabilitySettings;
    yield* manager.load();
    const capabilities = createMcpCapabilities(manager, settings);
    yield* capabilities.refreshCatalog;
    yield* capabilities.applySavedSettings();
    yield* settings.publish;
    yield* settings.changes.pipe(
      Stream.runForEach(() =>
        capabilities
          .applySavedSettings()
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning('MCP server could not be switched').pipe(
                Effect.annotateLogs({ event: 'mcp.switch_failed', error: errorMessage(error) }),
              ),
            ),
          ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    return McpCapabilities.of(capabilities);
  }),
);
