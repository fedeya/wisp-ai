import { expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Deferred, Effect, Exit, Fiber } from 'effect';
import { errorText } from '@wisp/agent/contract/errors';
import type { GameCall } from '@wisp/wow-bridge';
import { gameAccess } from './game-access-fixture.ts';
import { newChat } from '#/chat';
import { initialSession, make as makeSession } from '#/session';

const workingChat = (proactive = false) => ({
  ...newChat('chat', 'addon'),
  status: 'working' as const,
  agentSession: 'eve',
  characterKey: 'Realm-Name',
  proactive,
});

/** What the model reads when `call` fails. */
const failureText = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.flip(call).pipe(Effect.map(errorText));

const allEnabled = () => Effect.succeed(true);
const noMcp = { call: () => Effect.die('No MCP call in this test') };
const waypoint = {
  kind: 'set_waypoint' as const,
  args: { mapId: 1, x: 50, y: 50, label: 'NPC', source: 'user', navigate: true },
};

it.effect(
  'actions run without a character identity and add the expected character when known',
  () =>
    Effect.gen(function* () {
      const unknown = { ...workingChat(), id: 'unknown', characterKey: undefined };
      const known = {
        ...workingChat(),
        agentSession: 'known',
        characterKey: JSON.stringify(['WoW Forever', '', 'Fedrath']),
      };
      const request = vi.fn((_input: GameCall) => Effect.succeed({ status: 'completed' }));
      const game = yield* gameAccess({
        chats: [unknown, known, { ...workingChat(true), agentSession: 'automatic' }],
        requestGame: request,
        enabled: allEnabled,
        mcpManager: noMcp,
      });
      for (const agentSession of ['eve', 'known']) {
        expect(yield* game.runGameAction(agentSession, waypoint)).toEqual({ status: 'completed' });
      }
      expect(yield* failureText(game.runGameAction('automatic', waypoint))).toBe(
        'Automatic suggestions cannot change settings, memory, panels, macros or map markers',
      );
      expect(
        request.mock.calls.map(([input]) =>
          input.operation.kind === 'act' ? input.operation.action : undefined,
        ),
      ).toEqual([waypoint, { ...waypoint, expectedCharacter: { realm: '', name: 'Fedrath' } }]);
    }),
);

it.effect('a game call reaches the game after its turn changed the chat meanwhile', () =>
  Effect.gen(function* () {
    const chat = workingChat();
    const session = yield* makeSession({ ...initialSession([chat]), activeTransport: 'addon' });
    const request = vi.fn<(input: GameCall) => Effect.Effect<{ status: string }>>(() =>
      Effect.succeed({ status: 'completed' }),
    );
    const game = yield* gameAccess({
      chats: [chat],
      session,
      requestGame: request,
      // The turn stores a new chat (a streamed reply, say) while the call is authorized.
      enabled: () =>
        session
          .updateChat(chat.id, (chat) => ({ ...chat, title: 'Renamed' }))
          .pipe(Effect.as(true)),
      mcpManager: noMcp,
    });
    expect(yield* game.runGameAction('eve', waypoint)).toEqual({ status: 'completed' });
    expect(request).toHaveBeenCalledOnce();
    // A chat whose turn settled meanwhile is not working anymore.
    const settled = yield* gameAccess({
      chats: [chat],
      session,
      requestGame: request,
      enabled: () =>
        session.updateChat(chat.id, (chat) => ({ ...chat, status: 'done' })).pipe(Effect.as(true)),
      mcpManager: noMcp,
    });
    expect(yield* failureText(settled.runGameAction('eve', waypoint))).toBe(
      'No active connection for this character',
    );
    expect(request).toHaveBeenCalledOnce();
  }),
);

it.effect('raw loot reads require the dungeon loot capability', () =>
  Effect.gen(function* () {
    const chat = workingChat();
    const requestGame = vi.fn(() => Effect.succeed({ status: 'available', data: { items: [] } }));
    let allowed = false;
    const game = yield* gameAccess({
      chats: [chat],
      requestGame,
      enabled: (key) => Effect.sync(() => key === 'tool:dungeon_loot' && allowed),
      mcpManager: noMcp,
    });
    const inspection = { kind: 'gear_candidates' as const, args: { itemIds: [14149] } };
    expect(yield* failureText(game.readGearCandidates('eve', inspection.args))).toBe(
      'This tool is disabled in Settings',
    );
    expect(requestGame).not.toHaveBeenCalled();
    allowed = true;
    expect(yield* game.readGearCandidates('eve', inspection.args)).toMatchObject({
      status: 'available',
    });
    expect(requestGame).toHaveBeenCalledExactlyOnceWith({
      chat: chat.id,
      session: 'addon',
      agent: true,
      operation: { kind: 'inspect', inspection },
    });
  }),
);

it.effect('armor search can read catalog candidates with its own tool permission', () =>
  Effect.gen(function* () {
    const chat = workingChat();
    const requestGame = vi.fn(() =>
      Effect.succeed({ status: 'available', data: { items: [{ id: 14_149 }] } }),
    );
    let everloot = false;
    const game = yield* gameAccess({
      chats: [chat],
      requestGame,
      enabled: (key) =>
        Effect.sync(
          () =>
            key === 'tool:search_armor' ||
            (everloot && ['mcp:everloot', 'mcp_tool:everloot:item_categories'].includes(key)),
        ),
      mcpManager: {
        call: () =>
          Effect.succeed({ content: [], structuredContent: { items: [{ itemId: 14_149 }] } }),
      },
    });
    const search = { slot: 'feet', armorType: 'cloth', quality: ['rare'] } as const;
    expect(yield* failureText(game.searchArmor('eve', search))).toBe(
      'Gear search needs the Everloot integration and its item categories tool, which are off in Settings',
    );
    everloot = true;
    expect(yield* game.searchArmor('eve', search)).toMatchObject({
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
  }),
);

it.effect('item sources fail as the model reads it when the addon reading is malformed', () =>
  Effect.gen(function* () {
    const game = yield* gameAccess({
      chats: [workingChat()],
      requestGame: () => Effect.succeed({ data: { npcs: [{ id: '2266' }] } }),
      enabled: (key) => Effect.succeed(!key.startsWith('mcp')),
      mcpManager: noMcp,
    });
    expect(yield* failureText(game.itemSources('eve', { itemIds: [2589] }))).toContain('number');
  }),
);

it.effect('game inspection methods validate their readings and keep addon failure replies', () =>
  Effect.gen(function* () {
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
    const game = yield* gameAccess({
      chats: [chat],
      requestGame,
      enabled: allEnabled,
      mcpManager: noMcp,
    });
    expect(yield* failureText(game.readGearCandidates('eve', { itemIds: [14149] }))).toContain(
      'number',
    );
    expect(yield* game.readTarget('eve', {})).toEqual(failure);
    expect(yield* game.readTarget('eve', {})).toMatchObject({
      status: 'available',
      data: { level: 23, nativeExtension: 'preserved' },
    });
    expect(yield* game.readGearCandidates('eve', { itemIds: [14149] })).toMatchObject({
      data: { items: [{ id: 14149, stats: [] }] },
    });
  }),
);

it.effect('interrupting an inspection interrupts the pending game request', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const game = yield* gameAccess({
      chats: [workingChat()],
      requestGame: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      enabled: allEnabled,
      mcpManager: noMcp,
    });
    const reply = yield* Effect.forkChild(game.readTarget('eve', {}));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(reply);
    expect(Exit.hasInterrupts(yield* Fiber.await(reply))).toBe(true);
    yield* Deferred.await(interrupted);
  }),
);
