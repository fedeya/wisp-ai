// @effect-migrated
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import {
  ConfigProvider,
  Context,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Scope,
} from 'effect';
import * as Agent from '@wisp/agent/engine';
import { AgentCapabilities, AgentConfig } from '@wisp/agent/config';
import type * as AgentModels from '@wisp/agent/contract/agent-rpc';
import type * as AgentTitle from '@wisp/agent/contract/conversation-title';
import type * as AgentDatabase from '@wisp/agent/contract/database';
import type * as Game from '@wisp/agent/contract/game';
import type * as Memory from '@wisp/agent/contract/memory';
import type * as AgentPanels from '@wisp/agent/contract/panels';
import * as AgentPresentation from '@wisp/agent/contract/reply-presentation';
import type * as AgentRoutines from '@wisp/agent/contract/routines';
import type * as AgentSimulation from '@wisp/agent/contract/simulation';
import type * as AgentWebSearch from '@wisp/agent/contract/web-search';
import { McpManager, McpTools } from '@wisp/agent/mcp';
import { AccountOperations } from '#/auth';
import { CapabilitySettings } from '#/capabilities';
import { defaultModel } from '#/chat';
import { LatestFailures } from '#/models';
import * as AppConfig from '#/platform/config';
import { errorMessage } from '#/platform/errors';
import { Lifecycle } from '#/platform/lifecycle';
import { serverLogging } from '#/platform/logger';
import { makeAgentPresentation, SessionState } from '#/session';
import type { Settings } from '#/settings';
import type { AgentEngine } from '../agent/agent-session.ts';
import { AgentHistory, historyStoreLayer } from './history-repo.ts';
import { EngineReady } from './ready.ts';
import { make as makeTurnRunner, TurnRunner } from './runner.ts';

/** The in-process agent the turns run on. */
export class Engine extends Context.Service<
  Engine,
  {
    /** The agent's sessions, through the Promise API the turn runner and the packets use. */
    readonly sessions: AgentEngine;
    /** Completes once the engine has loaded, or failed to load and logged why. */
    readonly loaded: Effect.Effect<void>;
  }
>()('@wisp/server/turns/Engine') {}

/** The ports the agent's tools ask the server through, besides the reply presentation. */
type AgentPorts =
  | Game.Service
  | Memory.Service
  | AgentPanels.Service
  | AgentModels.ModelHost
  | AgentRoutines.Service
  | AgentTitle.Service
  | AgentDatabase.Service
  | AgentWebSearch.Service
  | AgentSimulation.Service;

/**
 * The agent engine on the server's ports, and the turn runner on it. The
 * engine starts loading when the layer is built and opens `EngineReady` once
 * it has. Closing closes the engine, then interrupts the turns still running
 * and waits for them and for the titles being generated.
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const ports = yield* Effect.context<AgentPorts>();
    const session = yield* SessionState;
    const capabilities = yield* CapabilitySettings;
    const mcpManager = yield* McpManager.Service;
    const history = yield* AgentHistory;
    const ready = yield* EngineReady;
    const { stopping } = yield* Lifecycle;
    const accounts = yield* AccountOperations;
    const failures = yield* LatestFailures;
    const { paths } = yield* AppConfig.AppConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const chatModel = Effect.provideContext(
      defaultModel,
      yield* Effect.context<Settings | SessionState>(),
    );

    // The reply presentation reaches the turn runner, which is made after the engine.
    const presentation = yield* makeAgentPresentation((chat, callId, input) =>
      turns.present(chat, callId, input),
    );
    const agentMcp = McpTools.layerWithPolicy({
      allowed: Effect.fnUntraced(function* (server: string, tool?: string) {
        return (
          (yield* capabilities.enabled('mcp:' + server)) &&
          (!tool || (yield* capabilities.enabled('mcp_tool:' + server + ':' + tool)))
        );
      }),
      readOnly: (agentSession) =>
        Effect.map(session.get, ({ chats }) =>
          chats.some(
            (chat) =>
              chat.agentSession === agentSession && chat.proactive && chat.status === 'working',
          ),
        ),
    });
    const agentLayer = Agent.layer.pipe(
      Layer.provide(agentMcp),
      Layer.provide(Layer.succeed(McpManager.Service, mcpManager)),
      Layer.provide(AgentCapabilities.layerFromFile(() => capabilities.agentFile)),
      Layer.provide(NodeFileSystem.layer),
      // The agent runs in process; its model history lives next to the chats.
      Layer.provide(
        Agent.SessionHistory.layer.pipe(
          Layer.provide(historyStoreLayer),
          Layer.provide(Layer.succeed(AgentHistory, history)),
        ),
      ),
      Layer.provide(Layer.succeed(Agent.EngineConfig, Agent.EngineConfig.of({}))),
      Layer.provide(Layer.succeed(AgentConfig.AgentConfig, yield* AgentConfig.AgentConfig)),
      Layer.provide(Layer.succeedContext(ports)),
      Layer.provide(Layer.succeed(AgentPresentation.Service, presentation)),
      Layer.provideMerge(serverLogging),
      // Turns run in the engine's own runtime: give it the server's configuration so
      // its environment reads match what the MCP manager saw when it was tested.
      Layer.provideMerge(ConfigProvider.layer(yield* ConfigProvider.ConfigProvider)),
    );
    const engineScope = yield* Scope.fork(yield* Scope.Scope, 'sequential');
    const engine = yield* Agent.make(agentLayer).pipe(Scope.provide(engineScope));

    // Typed here: the presentation above calls it before it exists.
    const turns: TurnRunner['Service'] = yield* makeTurnRunner({
      engine,
      ready,
      stopping,
      defaultModel: chatModel,
      accountBusy: accounts.busy,
      modelFailures: failures,
      // Tools of the MCP connections the player added stay generic.
      isCustomMcpConnection: (name) =>
        Effect.map(mcpManager.list(), (servers) =>
          servers.some((server) => server.name === name.replace(/-/g, '_')),
        ),
    });
    // Registered after the runner, so the engine closes before the runner drains:
    // the turns were interrupted when Wisp started stopping.
    yield* Effect.addFinalizer(() => Scope.close(engineScope, Exit.void));

    yield* Effect.all(
      [
        AppConfig.retireLegacyEngine(paths.legacyEngine),
        fs.remove(path.join(paths.runtime, 'eve.log'), { force: true }),
      ],
      { concurrency: 'unbounded', discard: true },
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not remove the old Eve engine folder').pipe(
          Effect.annotateLogs({
            event: 'agent.legacy_engine_cleanup_failed',
            error: errorMessage(error),
          }),
        ),
      ),
      Effect.forkScoped,
    );
    // Histories no conversation refers to belong to deleted chats or reset sessions.
    yield* history.prune.pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not prune agent history').pipe(
          Effect.annotateLogs({ event: 'agent.history_prune_failed', error: errorMessage(error) }),
        ),
      ),
    );
    const loading = yield* engine.preload.pipe(
      Effect.matchEffect({
        onSuccess: () => Effect.asVoid(ready.open),
        onFailure: (error) =>
          Effect.logError('Agent failed to load').pipe(
            Effect.annotateLogs({ event: 'agent.preload_failed', error: errorMessage(error) }),
          ),
      }),
      Effect.forkScoped,
    );

    return Context.make(TurnRunner, turns).pipe(
      Context.add(
        Engine,
        Engine.of({ sessions: engine, loaded: Effect.asVoid(Fiber.await(loading)) }),
      ),
    );
  }),
);
