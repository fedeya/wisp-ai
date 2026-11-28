import { test } from 'vitest';
import assert from 'node:assert/strict';
import { defaultCapabilities } from '@wisp/protocol/capabilities';
import { Effect, Schema } from 'effect';
import { CapabilityFileError } from '#/capabilities';
import {
  createMcpCapabilities,
  mcpCapabilityCatalog,
} from '../src/integrations/mcp/mcp-capabilities.ts';
import { mcpDefinition } from '@wisp/protocol/mcp-setup';
import * as Everloot from '@wisp/agent/everloot';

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

test('a capability write failure restores the MCP server switch and preserves the error', async () => {
  const server = Schema.decodeUnknownSync(mcpDefinition)({
    name: 'notes',
    url: 'https://example.com/mcp',
  });
  let serverEnabled = server.enabled;
  const switches: boolean[] = [];
  const manager = {
    bundled: [],
    list: () => Effect.sync(() => [{ ...server, args: [...server.args], enabled: serverEnabled }]),
    disconnect: () => Effect.void,
    setEnabled: (_key: string, enabled: boolean) =>
      Effect.sync(() => {
        switches.push(enabled);
        serverEnabled = enabled;
        return undefined;
      }),
  };
  const failure = new CapabilityFileError({
    file: 'capabilities.json',
    message: 'Capability write failed',
    cause: null,
  });
  const saves: [string, boolean][] = [];
  const { setCapability } = createMcpCapabilities(manager, {
    configured: () => Effect.succeed(true),
    setCatalog: () => Effect.void,
    set: (id, enabled) =>
      Effect.suspend(() => {
        saves.push([id, enabled]);
        return Effect.fail(failure);
      }),
  });

  await assert.rejects(Effect.runPromise(setCapability('mcp:notes', false)), (error) => {
    assert.equal(error, failure);
    return true;
  });
  assert.deepEqual(switches, [false, true]);
  assert.deepEqual(saves, [['mcp:notes', false]]);
});
