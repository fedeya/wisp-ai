import { test, expect, vi } from 'vitest';
import { Effect } from 'effect';
import type { GameCall } from '@wisp/wow-bridge';
import { gameAccess } from './game-access-fixture.ts';
import { newChat } from '#/chat';
import { initialSession, make as makeSession } from '#/session';
import { failureText } from '../failure-text.ts';

const workingChat = (proactive = false) => ({
  ...newChat('chat', 'addon'),
  status: 'working' as const,
  agentSession: 'eve',
  characterKey: 'Realm-Name',
  proactive,
});

test('actions run without a character identity and add the expected character when known', async () => {
  const unknown = { ...workingChat(), id: 'unknown', characterKey: undefined };
  const known = {
    ...workingChat(),
    agentSession: 'known',
    characterKey: JSON.stringify(['WoW Forever', '', 'Fedrath']),
  };
  const request = vi.fn((_input: GameCall) => Effect.succeed({ status: 'completed' }));
  const game = gameAccess({
    chats: [unknown, known, { ...workingChat(true), agentSession: 'automatic' }],
    requestGame: request,
    enabled: () => true,
    mcpManager: { call: vi.fn() },
  });
  const waypoint = {
    kind: 'set_waypoint' as const,
    args: { mapId: 1, x: 50, y: 50, label: 'NPC', source: 'user', navigate: true },
  };
  for (const agentSession of ['eve', 'known']) {
    await expect(Effect.runPromise(game.runGameAction(agentSession, waypoint))).resolves.toEqual({
      status: 'completed',
    });
  }
  await expect(failureText(game.runGameAction('automatic', waypoint))).resolves.toBe(
    'Automatic suggestions cannot change settings, memory, panels, macros or map markers',
  );
  expect(
    request.mock.calls.map(([input]) =>
      input.operation.kind === 'act' ? input.operation.action : undefined,
    ),
  ).toEqual([waypoint, { ...waypoint, expectedCharacter: { realm: '', name: 'Fedrath' } }]);
});

test('a game call reaches the game after its turn changed the chat meanwhile', async () => {
  const chat = workingChat();
  const session = Effect.runSync(
    makeSession({ ...initialSession([chat]), activeTransport: 'addon' }),
  );
  const request = vi.fn<(input: GameCall) => Effect.Effect<{ status: string }>>(() =>
    Effect.succeed({ status: 'completed' }),
  );
  const waypoint = {
    kind: 'set_waypoint' as const,
    args: { mapId: 1, x: 50, y: 50, label: 'NPC', source: 'user', navigate: true },
  };
  const game = gameAccess({
    chats: [chat],
    session,
    requestGame: request,
    // The turn stores a new chat (a streamed reply, say) while the call is authorized.
    enabled: () => {
      Effect.runSync(session.updateChat(chat.id, (chat) => ({ ...chat, title: 'Renamed' })));
      return true;
    },
    mcpManager: { call: () => Effect.die('No MCP call in this test') },
  });
  await expect(Effect.runPromise(game.runGameAction('eve', waypoint))).resolves.toEqual({
    status: 'completed',
  });
  expect(request).toHaveBeenCalledOnce();
  // A chat whose turn settled meanwhile is not working anymore.
  const settled = gameAccess({
    chats: [chat],
    session,
    requestGame: request,
    enabled: () => {
      Effect.runSync(session.updateChat(chat.id, (chat) => ({ ...chat, status: 'done' })));
      return true;
    },
    mcpManager: { call: () => Effect.die('No MCP call in this test') },
  });
  await expect(failureText(settled.runGameAction('eve', waypoint))).resolves.toBe(
    'No active connection for this character',
  );
  expect(request).toHaveBeenCalledOnce();
});

test('raw loot reads require the dungeon loot capability', async () => {
  const chat = workingChat();
  const requestGame = vi.fn(() => Effect.succeed({ status: 'available', data: { items: [] } }));
  let allowed = false;
  const game = gameAccess({
    chats: [chat],
    requestGame,
    enabled: (key) => key === 'tool:dungeon_loot' && allowed,
    mcpManager: { call: vi.fn() },
  });
  const inspection = { kind: 'gear_candidates' as const, args: { itemIds: [14149] } };
  await expect(failureText(game.readGearCandidates('eve', inspection.args))).resolves.toBe(
    'This tool is disabled in Settings',
  );
  expect(requestGame).not.toHaveBeenCalled();
  allowed = true;
  await expect(
    Effect.runPromise(game.readGearCandidates('eve', inspection.args)),
  ).resolves.toMatchObject({
    status: 'available',
  });
  expect(requestGame).toHaveBeenCalledExactlyOnceWith({
    chat: chat.id,
    session: 'addon',
    agent: true,
    operation: { kind: 'inspect', inspection },
  });
});

test('armor search can read catalog candidates with its own tool permission', async () => {
  const chat = workingChat();
  const requestGame = vi.fn(() =>
    Effect.succeed({ status: 'available', data: { items: [{ id: 14_149 }] } }),
  );
  const game = gameAccess({
    chats: [chat],
    requestGame,
    enabled: (key) =>
      ['tool:search_armor', 'mcp:everloot', 'mcp_tool:everloot:item_categories'].includes(key),
    mcpManager: {
      call: () =>
        Effect.succeed({ content: [], structuredContent: { items: [{ itemId: 14_149 }] } }),
    },
  });

  await expect(
    Effect.runPromise(
      game.searchArmor('eve', { slot: 'feet', armorType: 'cloth', quality: ['rare'] }),
    ),
  ).resolves.toMatchObject({
    status: 'available',
    catalog: { listed: 1 },
    data: { items: [{ id: 14_149 }] },
  });
  expect(requestGame).toHaveBeenCalledExactlyOnceWith({
    chat: chat.id,
    session: 'addon',
    agent: true,
    operation: {
      kind: 'inspect',
      inspection: { kind: 'gear_candidates', args: { itemIds: [14_149] } },
    },
  });
});

test('game inspection methods validate their readings and keep addon failure replies', async () => {
  const chat = workingChat();
  const failure = { status: 'unavailable', error: 'No target selected' };
  const requestGame = vi
    .fn<() => Effect.Effect<unknown>>()
    .mockReturnValueOnce(
      Effect.succeed({ status: 'available', data: { items: [{ id: '14149' }] } }),
    )
    .mockReturnValueOnce(Effect.succeed(failure))
    .mockReturnValueOnce(
      Effect.succeed({
        status: 'available',
        data: { level: 23, note: 'Target', nativeExtension: 'preserved' },
      }),
    )
    .mockReturnValueOnce(
      Effect.succeed({ status: 'available', data: { items: [{ id: 14149, stats: [] }] } }),
    );
  const game = gameAccess({
    chats: [chat],
    requestGame,
    enabled: () => true,
    mcpManager: { call: vi.fn() },
  });
  const readGear = () => Effect.runPromise(game.readGearCandidates('eve', { itemIds: [14149] }));
  await expect(
    failureText(game.readGearCandidates('eve', { itemIds: [14149] })),
  ).resolves.toContain('number');
  await expect(Effect.runPromise(game.readTarget('eve', {}))).resolves.toEqual(failure);
  await expect(Effect.runPromise(game.readTarget('eve', {}))).resolves.toMatchObject({
    status: 'available',
    data: { level: 23, nativeExtension: 'preserved' },
  });
  await expect(readGear()).resolves.toMatchObject({ data: { items: [{ id: 14149, stats: [] }] } });
});

test('interrupting an in-process inspection aborts the pending game request', async () => {
  const chat = workingChat();
  let seen: AbortSignal | undefined;
  const request = vi.fn(() =>
    Effect.promise((signal) => {
      seen = signal;
      return new Promise(() => {});
    }),
  );
  const game = gameAccess({
    chats: [chat],
    requestGame: request,
    enabled: () => true,
    mcpManager: { call: vi.fn() },
  });
  const client = new AbortController();
  const reply = Effect.runPromiseExit(game.readTarget('eve', {}), {
    signal: client.signal,
  });
  try {
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    expect(seen?.aborted).toBe(false);
    client.abort();
    expect((await reply)._tag).toBe('Failure');
    await vi.waitFor(() => expect(seen?.aborted).toBe(true));
  } finally {
    client.abort();
    await reply;
  }
});
