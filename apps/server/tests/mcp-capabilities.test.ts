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
  const servers = [
    {
      name: 'notes',
      url: 'https://user:secret@example.com/mcp?token=abc#frag',
      enabled: true,
      tools: [{ name: 'search', description: 'd'.repeat(600) }],
    },
    { name: 'local', enabled: false, description: 'Local helper' },
  ] as unknown as Server[];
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
 * `failSwitch` makes the next switch fail as a full disk would.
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
        if (yield* Ref.getAndSet(failSwitch, false)) {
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
  };
});

describe('McpCapabilities', () => {
  it.effect('switches an MCP server once its switch is saved', () =>
    Effect.gen(function* () {
      const { settings, events, next } = yield* services;
      yield* Queue.clear(events);
      yield* settings.set('mcp:notes', false);
      expect(yield* next).toBe('save capabilities.json');
      expect(yield* next).toBe('switch notes false');
      yield* settings.set('mcp:notes', true);
      expect(yield* next).toBe('save capabilities.json');
      expect(yield* next).toBe('switch notes true');
      // A bundled server has nothing to switch; switched off, it loses its connection.
      yield* settings.set('mcp:everloot', false);
      expect(yield* next).toBe('save capabilities.json');
      expect(yield* next).toBe('disconnect everloot');
    }),
  );

  it.effect(
    'keeps a switch whose server could not be switched, logs it and tries with the next change',
    () =>
      Effect.gen(function* () {
        const { settings, events, next, failSwitch } = yield* services;
        yield* Queue.clear(events);
        yield* Ref.set(failSwitch, true);
        // Saved, so the request succeeds; the server stays as it was.
        yield* settings.set('mcp:notes', false);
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
        yield* settings.set('tool:get_quest', false);
        expect(yield* next).toBe('save capabilities.json');
        expect(yield* next).toBe('switch notes false');
      }).pipe(Effect.provide(serverLogging)),
  );
});
