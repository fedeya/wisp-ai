import { test } from 'vitest';
import assert from 'node:assert/strict';
import { describe, expect, it } from '@effect/vitest';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import { defaultCapabilities, toolFeatures } from '@wisp/protocol/capabilities';
import { Context, Effect, FileSystem, Layer, Path, Queue, Ref, Schema } from 'effect';
import * as Capabilities from '#/capabilities';
import { McpCapabilities, capabilitiesLayer, mcpCapabilityCatalog } from '#/integrations/mcp';
import { serverLogging } from '#/platform/logger';
import { mcpDefinition } from '@wisp/protocol/mcp-setup';
import { Everloot, McpManager } from '@wisp/agent/mcp';
import { featuresAt } from './capabilities/fixture.ts';
import { logged } from './logged.ts';

type Server = Parameters<typeof mcpCapabilityCatalog>[0][number];

test('adds MCP servers and tools after the built-in capabilities without URL secrets', () => {
  const servers: Server[] = [
    {
      name: 'notes',
      description: '',
      transport: 'http',
      url: 'https://user:secret@example.com/mcp?token=abc#frag',
      args: [],
      enabled: true,
      tools: [{ name: 'search', description: 'd'.repeat(600) }],
    },
    {
      name: 'local',
      description: 'Local helper',
      transport: 'stdio',
      command: 'local-helper',
      args: [],
      enabled: false,
    },
  ];
  const catalog = mcpCapabilityCatalog(servers, [Everloot.profile]);
  const bundledStart = defaultCapabilities().length;
  const customStart = bundledStart + Everloot.capabilities.length;
  assert.deepEqual(catalog.slice(bundledStart, customStart), Everloot.capabilities);
  const added = catalog.slice(customStart);
  assert.deepEqual(added, [
    {
      id: 'mcp:notes',
      kind: 'mcp',
      name: 'notes',
      group: 'integrations',
      defaultEnabled: true,
      description: 'notes - https://example.com/mcp',
    },
    {
      id: 'mcp_tool:notes:search',
      name: 'search',
      group: 'integrations',
      parent: 'mcp:notes',
      description: 'd'.repeat(500),
    },
    {
      id: 'mcp:local',
      kind: 'mcp',
      name: 'local',
      group: 'integrations',
      defaultEnabled: false,
      description: 'Local helper - Local stdio server',
    },
  ]);
});

/**
 * The MCP capabilities over capability settings kept in memory and a manager
 * with one custom server, `notes`, and the bundled Everloot. `events` gets
 * each save of `capabilities.json` and each server switch, in order, and
 * `failSwitch` makes the switches fail as a full disk would while it is on.
 */
const services = Effect.gen(function* () {
  const events = yield* Queue.unbounded<string>();
  const failSwitch = yield* Ref.make(false);
  const server = yield* Schema.decodeUnknownEffect(mcpDefinition)({
    name: 'notes',
    url: 'https://example.com/mcp',
  });
  const enabled = yield* Ref.make(server.enabled);
  const manager = Layer.mock(McpManager.Service, {
    bundled: [Everloot.profile],
    load: () => Effect.void,
    list: () => Effect.map(Ref.get(enabled), (on) => [{ ...server, enabled: on }]),
    setEnabled: (key, on) =>
      Effect.gen(function* () {
        if (yield* Ref.get(failSwitch)) {
          return yield* new McpManager.McpConfigurationError({
            message: 'ENOSPC: no space left on device',
          });
        }
        if ((yield* Ref.get(enabled)) !== on) {
          yield* Ref.set(enabled, on);
          yield* Queue.offer(events, `switch ${key} ${String(on)}`);
        }
      }),
    disconnect: (key) => Queue.offer(events, `disconnect ${key}`),
  });
  const fileSystem = FileSystem.layerNoop({
    makeDirectory: () => Effect.void,
    remove: () => Effect.void,
    rename: (_from, to) => Queue.offer(events, `save ${to}`),
    writeFileString: () => Effect.void,
  });
  const context = yield* Layer.build(
    capabilitiesLayer.pipe(
      Layer.provideMerge(
        Capabilities.settingsLayerWith({
          file: 'capabilities.json',
          agentFile: 'agent-capabilities.json',
          catalog: defaultCapabilities(),
          toolFlags: toolFeatures,
        }),
      ),
      Layer.provide([manager, featuresAt(Effect.succeed({}))]),
      Layer.provide([fileSystem, Path.layer, NodeCrypto.layerSecureRandom]),
    ),
  );
  /** The next event that is not a write of the agent's file. */
  const next = Queue.take(events).pipe(
    Effect.repeat({ until: (event) => event !== 'save agent-capabilities.json' }),
  );
  return {
    settings: Context.get(context, Capabilities.CapabilitySettings),
    mcp: Context.get(context, McpCapabilities),
    events,
    next,
    failSwitch,
    /** Whether `notes` is on in the manager now. */
    notesOn: Ref.get(enabled),
  };
});

describe('McpCapabilities', () => {
  it.effect('saves a switch, and then switches its MCP server', () =>
    Effect.gen(function* () {
      const { mcp, events, next } = yield* services;
      yield* Queue.clear(events);
      yield* mcp.setCapability('mcp:notes', false);
      // Saved first; the server is switched before the request ends.
      expect(
        (yield* Queue.clear(events)).filter((event) => event !== 'save agent-capabilities.json'),
      ).toEqual(['save capabilities.json', 'switch notes false']);
      yield* mcp.setCapability('mcp:notes', true);
      expect(yield* next).toBe('save capabilities.json');
      expect(yield* next).toBe('switch notes true');
      // A bundled server has nothing to switch; switched off, it loses its connection.
      yield* mcp.setCapability('mcp:everloot', false);
      expect(yield* next).toBe('save capabilities.json');
      expect(yield* next).toBe('disconnect everloot');
    }),
  );

  it.effect('switches an MCP server whose switch was saved elsewhere', () =>
    Effect.gen(function* () {
      const { settings, events, next } = yield* services;
      yield* Queue.clear(events);
      yield* settings.set('mcp:notes', false);
      expect(yield* next).toBe('save capabilities.json');
      expect(yield* next).toBe('switch notes false');
    }),
  );

  it.effect(
    'fails a switch whose server cannot be switched, keeps it saved and switches with the next change',
    () =>
      Effect.gen(function* () {
        const { mcp, settings, events, next, failSwitch } = yield* services;
        yield* Queue.clear(events);
        yield* Ref.set(failSwitch, true);
        const error = yield* Effect.flip(mcp.setCapability('mcp:notes', false));
        expect(error).toMatchObject({
          _tag: 'McpConfigurationError',
          message: 'ENOSPC: no space left on device',
        });
        // Nothing is undone: the switch stays saved, and the server as it was.
        expect(yield* next).toBe('save capabilities.json');
        assert.equal(yield* settings.configured('mcp:notes'), false);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));
        expect(yield* logged('mcp.switch_failed')).toMatchObject([
          { error: 'ENOSPC: no space left on device' },
        ]);
        expect((yield* Queue.clear(events)).filter((event) => event.startsWith('switch'))).toEqual(
          [],
        );
        // The next change switches it.
        yield* Ref.set(failSwitch, false);
        yield* settings.set('tool:get_quest', false);
        expect(yield* next).toBe('save capabilities.json');
        expect(yield* next).toBe('switch notes false');
      }).pipe(Effect.provide(serverLogging)),
  );

  // As the Desktop's save does: the new catalog first, then the server's switch.
  it.effect('leaves the server as a switch saved right after a catalog change says', () =>
    Effect.gen(function* () {
      const { mcp, settings, notesOn } = yield* services;
      yield* mcp.refreshCatalog;
      yield* mcp.setCapability('mcp:notes', false);
      assert.equal(yield* settings.configured('mcp:notes'), false);
      // Whatever the catalog change started has ended by now, with the new switch.
      assert.equal(yield* notesOn, false);
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
      assert.equal(yield* notesOn, false);
    }),
  );

  it.effect('fails a switch that cannot be saved, and switches nothing', () =>
    Effect.gen(function* () {
      const { mcp, events } = yield* services;
      yield* Queue.clear(events);
      const error = yield* Effect.flip(mcp.setCapability('tool:query_character', false));
      expect(error._tag).toBe('UnknownCapability');
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));
      expect(yield* Queue.clear(events)).toEqual([]);
    }),
  );
});
