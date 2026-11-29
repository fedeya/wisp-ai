// @effect-migrated
import { Effect, Layer, Ref } from 'effect';
import { McpManager } from '@wisp/agent/mcp';
import { characterLabel } from '@wisp/protocol/character-key';
import type { Status } from '@wisp/protocol/desktop';
import { ChatGPTAuth } from '#/auth';
import { CapabilitySettings } from '#/capabilities';
import { CharacterKeys, defaultModel } from '#/chat';
import { Features } from '#/features';
import { AppUpdate, GameConnection } from '#/game';
import { WebSearch } from '#/integrations/search';
import { ModelConnections } from '#/models';
import { HostOperationError } from '#/platform/errors';
import { SessionState } from '#/session';
import type { Settings } from '#/settings';
import { EngineReady } from '#/turns';
import { PanelRepository } from '../panels/repo.ts';
import { RoutineRepository } from '../routines/repo.ts';
import { DesktopHost } from './desktop.ts';

/** The status the desktop polls, read from each domain when it asks, and the stop it asks for. */
export const hostLayer = (requestStop: Effect.Effect<void>) =>
  Layer.effect(
    DesktopHost,
    Effect.gen(function* () {
      const characterKeys = yield* CharacterKeys;
      const webSearch = yield* WebSearch;
      const chatgpt = yield* ChatGPTAuth;
      const connections = yield* ModelConnections;
      const session = yield* SessionState;
      const capabilities = yield* CapabilitySettings;
      const mcpManager = yield* McpManager.Service;
      const panels = yield* PanelRepository;
      const routines = yield* RoutineRepository;
      const features = yield* Features;
      const ready = yield* EngineReady;
      const connection = yield* GameConnection;
      const appUpdate = yield* AppUpdate;
      const chatModel = Effect.provideContext(
        defaultModel,
        yield* Effect.context<Settings | SessionState>(),
      );
      const status = Effect.gen(function* () {
        const characters = yield* characterKeys.names;
        const search = yield* webSearch.state;
        const status: Status = {
          ready: ready.isOpen(),
          gameConnected: yield* connection.gameConnected,
          auth: yield* chatgpt.state,
          connections: yield* connections.list,
          modelConnected: yield* connections.connected(yield* chatModel),
          search,
          model: yield* chatModel,
          activeTurns: (yield* session.get).chats.filter((c) => c.status === 'working').length,
          integrations: yield* capabilities.snapshot,
          mcps: yield* Effect.forEach(yield* mcpManager.list(), (s) =>
            Effect.map(capabilities.enabled('mcp:' + s.name), (enabled) => ({
              ...s,
              enabled: s.enabled && enabled,
            })),
          ),
          panels: (yield* panels.all).map((p) => ({
            ...p,
            character: characterLabel(p.characterKey, characters, ' - '),
          })),
          routines: yield* routines.list(),
          routineRuns: yield* routines.history({ includeSilent: false, limit: 200 }),
          characters,
          appUpdate: yield* Ref.get(appUpdate),
          features: yield* features.state,
        };
        return status;
      });
      return DesktopHost.of({
        status: status.pipe(Effect.mapError((cause) => new HostOperationError({ cause }))),
        requestStop,
      });
    }),
  );
