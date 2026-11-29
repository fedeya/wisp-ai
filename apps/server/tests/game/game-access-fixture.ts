import { Effect, Layer } from 'effect';
import type { McpManager } from '@wisp/agent/mcp';
import type { Connection } from '@wisp/wow-bridge';
import { CapabilitySettings } from '#/capabilities';
import { initialSession, layerFrom } from '#/session';
import type { Chat } from '#/session';
import { make as makeGameAccess } from '../../src/game/agent-game-access.ts';

/**
 * The agent's game port on a session whose game window is `addon` and whose
 * chats are `chats`, with the capabilities that `enabled` reads as on when
 * they are asked about.
 */
export const gameAccess = (deps: {
  readonly chats: readonly Chat[];
  readonly enabled: (id: string) => boolean;
  readonly requestGame: Connection['request'];
  readonly mcpManager: Pick<McpManager.Interface, 'call'>;
}) =>
  Effect.runSync(
    makeGameAccess({ requestGame: deps.requestGame, mcpManager: deps.mcpManager }).pipe(
      Effect.provide(layerFrom({ ...initialSession([...deps.chats]), activeTransport: 'addon' })),
      Effect.provide(
        Layer.mock(CapabilitySettings, {
          agentFile: 'agent-capabilities.json',
          enabled: (id) => Effect.sync(() => deps.enabled(id)),
        }),
      ),
    ),
  );
