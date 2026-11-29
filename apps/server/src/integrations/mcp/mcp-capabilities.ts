// @effect-migrated
import { defaultCapabilities, type Capability } from '@wisp/protocol/capabilities';
import { Context, Effect, Layer, Semaphore, Stream } from 'effect';
import { CapabilitySettings } from '#/capabilities';
import type { CapabilityFileError, UnknownCapability } from '#/capabilities';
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

/** The MCP servers' capability switches, kept in step with the servers they switch. */
export class McpCapabilities extends Context.Service<
  McpCapabilities,
  {
    /** Rebuilds the capability catalog after the MCP server list changed. */
    readonly refreshCatalog: Effect.Effect<void>;
    /**
     * Starts or stops each MCP server as its saved capability switch says: a
     * custom server is switched in `mcp.json`, and a bundled one that is off
     * loses its connection. Runs one at a time, and stops at the first server
     * that cannot be switched.
     */
    readonly applySavedSettings: Effect.Effect<void, McpManager.McpConfigurationError>;
    /**
     * Saves a capability switch, then waits until the MCP servers are switched
     * as it says. Fails when the switch cannot be saved, and then nothing
     * changed, or when its server cannot be switched, and then the switch
     * stays saved and the server is switched with the next change.
     */
    readonly setCapability: (
      id: string,
      enabled: boolean,
    ) => Effect.Effect<
      void,
      UnknownCapability | CapabilityFileError | McpManager.McpConfigurationError
    >;
  }
>()('@wisp/server/integrations/mcp/McpCapabilities') {}

/** The MCP capabilities of `mcpManager`'s servers, switched as `capabilitySettings` says. */
export const make = Effect.fnUntraced(function* (
  mcpManager: Pick<McpManager.Interface, 'list' | 'setEnabled' | 'disconnect' | 'bundled'>,
  capabilitySettings: Pick<CapabilitySettings['Service'], 'configured' | 'set' | 'setCatalog'>,
) {
  // A switch and the next change's switch would otherwise read and write together.
  const switching = yield* Semaphore.make(1);
  const applySavedSettings = switching
    .withPermit(
      Effect.gen(function* () {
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
    )
    .pipe(Effect.withSpan('McpCapabilities.applySavedSettings'));
  return McpCapabilities.of({
    refreshCatalog: Effect.suspend(() => mcpManager.list()).pipe(
      Effect.flatMap((servers) =>
        capabilitySettings.setCatalog(mcpCapabilityCatalog(servers, mcpManager.bundled)),
      ),
    ),
    applySavedSettings,
    // The change this saves switches the servers too; waiting here tells the caller how it went.
    setCapability: Effect.fn('McpCapabilities.setCapability')(function* (
      id: string,
      enabled: boolean,
    ) {
      yield* capabilitySettings.set(id, enabled);
      yield* applySavedSettings;
    }),
  });
});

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
    const capabilities = yield* make(manager, settings);
    yield* capabilities.refreshCatalog;
    yield* capabilities.applySavedSettings;
    yield* settings.publish;
    yield* settings.changes.pipe(
      Stream.runForEach(() =>
        capabilities.applySavedSettings.pipe(
          Effect.catch((error) =>
            Effect.logWarning('MCP server could not be switched').pipe(
              Effect.annotateLogs({ event: 'mcp.switch_failed', error: errorMessage(error) }),
            ),
          ),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    return capabilities;
  }),
);
