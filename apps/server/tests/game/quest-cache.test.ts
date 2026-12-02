import { expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Effect } from 'effect';
import { errorText } from '@wisp/agent/contract/errors';
import { gameAccess } from './game-access-fixture.ts';
import type { CharacterSections } from '@wisp/agent/contract/game';
import { newChat, characterIdentity } from '#/chat';
import { rememberTurnQuests } from '#/turns';

it.effect(
  'GameAccess serves quests locally, fetches only missing sections, and respects refresh and permissions',
  () =>
    Effect.gen(function* () {
      const snapshot = {
        capturedAt: 123,
        sections: {
          character: { status: 'available', data: { name: 'Mage', realm: 'Realm' } },
          quests: {
            status: 'available',
            data: {
              quests: [
                {
                  id: 1492,
                  title: 'Cached delivery',
                  rewardXP: 850,
                  objectives: [],
                  complete: true,
                },
              ],
              count: 1,
              truncated: false,
            },
          },
        },
      };
      const chat = {
        ...newChat('chat', 'addon'),
        status: 'working' as const,
        agentSession: 'eve',
        characterKey: characterIdentity(snapshot),
      };
      rememberTurnQuests(chat, snapshot);
      let allowed = true;
      const request = vi.fn((_input: unknown) =>
        Effect.succeed({
          capturedAt: 130,
          sections: {
            talents: { status: 'available', data: { unspentPoints: 1 } },
            quests: { status: 'available', data: { quests: [], count: 0 } },
          },
        }),
      );
      const game = yield* gameAccess({
        chats: [chat],
        enabled: () => Effect.sync(() => allowed),
        requestGame: request,
        mcpManager: { call: () => Effect.die('No MCP call in this test') },
      });
      const read = (sections: CharacterSections, refresh?: boolean) =>
        game.readCharacter('eve', sections, refresh);
      expect(yield* read(['quests'])).toMatchObject({
        sections: { quests: { data: { quests: [{ title: 'Cached delivery', rewardXP: 850 }] } } },
      });
      expect(request).not.toHaveBeenCalled();
      expect(yield* read(['quests', 'talents'])).toMatchObject({
        sections: {
          quests: { data: { quests: [{ title: 'Cached delivery', rewardXP: 850 }] } },
          talents: { data: { unspentPoints: 1 } },
        },
      });
      expect(request).toHaveBeenLastCalledWith({
        chat: 'chat',
        session: 'addon',
        agent: true,
        operation: { kind: 'read', sections: ['talents'] },
      });
      yield* read(['quests'], true);
      expect(request).toHaveBeenLastCalledWith({
        chat: 'chat',
        session: 'addon',
        agent: true,
        operation: { kind: 'read', sections: ['quests'] },
      });
      allowed = false;
      expect(errorText(yield* Effect.flip(read(['quests'])))).toBe(
        'This tool is disabled in Settings',
      );
      expect(request).toHaveBeenCalledTimes(2);
    }),
);
