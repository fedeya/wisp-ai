import { isDeepStrictEqual } from 'node:util';
import { Effect, Exit, Layer, Logger, Predicate, Schema, Scope } from 'effect';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import { inspectionResults, unavailableGameAccess } from '../../src/contract/game.ts';
import * as Game from '../../src/contract/game.ts';
import * as Memory from '../../src/contract/memory.ts';
import { AgentCapabilities, AgentConfig } from '@wisp/agent/config';
import { Everloot, McpTools } from '@wisp/agent/mcp';
import * as ToolPorts from '../../src/contract/tool-ports.ts';
import {
  attachHarnessRunToError,
  createHarness,
  normalizeHarnessRun,
  toJsonValue,
} from 'vitest-evals';
import type { TranscriptEvent } from 'vitest-evals';
import { recordContextUsage } from '../../src/contract/context-usage.ts';
import {
  make,
  layer as agentLayer,
  EngineConfig,
  HostError,
  MemoryHistory,
  SessionHistory,
} from '@wisp/agent/engine';
import type { ToolStubOutcome } from '@wisp/agent/engine';
import { ModelHost } from '../../src/contract/agent-rpc.ts';
import { evalModelHost, type EvalModels } from './model-host.ts';
import { itemSourcesFixture, playerMessage } from '../fixtures/fedrath.ts';
import { gameItemReadings } from '../fixtures/dungeon-loot.ts';

const lootItems = gameItemReadings();
const itemSources = itemSourcesFixture();

export interface ToolStub {
  id: string;
  tool: string;
  match?: Record<string, { const: unknown } | RegExp>;
  outcome: ToolStubOutcome;
}

export interface WispInput {
  question: string;
  stubs: ToolStub[];
}

const decodeCapability = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }));
const decodeFailure = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.String }));

function matches(stub: ToolStub, tool: string, input: unknown) {
  if (stub.tool !== tool) {
    return false;
  }
  const fields = Predicate.isObject(input) ? input : {};
  return Object.entries(stub.match ?? {}).every(([key, rule]) => {
    const value = fields[key];
    return rule instanceof RegExp
      ? typeof value === 'string' && value.search(rule) !== -1
      : isDeepStrictEqual(value, rule.const);
  });
}

// The bridge's route each tool port replaced, as the evals named it before.
const evalRoutes = {
  title: '/title',
  panels: '/panels',
  present: '/present',
  routines: '/routines',
  simulate: '/simulate',
  webSearch: '/wowhead',
} satisfies Record<ToolPorts.ToolPort, string>;
/** A tool the case did not stub, which reaches the host the evals do not have. */
const evalRefusal = (port: ToolPorts.ToolPort) =>
  new HostError({
    cause: new Error('Not available in evals: stub this tool (' + evalRoutes[port] + ').'),
  });

// The catalog lookups run in the agent now, so an eval answers the ones its case
// does not stub as it did when they were a host port, instead of reaching TheWoWDB.
const catalogTools = new Set(['thewowdb__search_database', 'thewowdb__get_database_entity']);
const offline = (tool: string): ToolStubOutcome | undefined =>
  catalogTools.has(tool)
    ? { throw: { message: 'Not available in evals: stub this tool (/database).' } }
    : undefined;

/** Where a run reaches the eval bridge, and the capability settings it reads, if not the environment's. */
export interface EvalBridge extends EvalModels {
  readonly capabilitiesFile?: string;
}
let evalBridge: EvalBridge | undefined;
/** Points the harness's runs at the eval bridge; the eval workers set it for each test. */
export function useEvalBridge(bridge: EvalBridge | undefined) {
  evalBridge = bridge;
}

export const wispHarness = createHarness<WispInput, { reply: string }>({
  name: 'wisp',
  async run({ input, signal }) {
    const bridge = evalBridge;
    if (!bridge) {
      throw new Error('Start the eval bridge before running evals.');
    }
    const config = EngineConfig.of({
      stub: (tool, args) =>
        input.stubs.find((stub) => matches(stub, tool, args))?.outcome ?? offline(tool),
    });
    const gameAccess = Game.Service.of({
      ...unavailableGameAccess,
      itemSources: (_session, args) =>
        Effect.sync(() => ({
          status: 'available',
          items: [...new Set(args.itemIds)].map(
            (itemId) =>
              itemSources[itemId] ?? {
                itemId,
                sourceKnown: false,
                sourcesStatus: 'available',
              },
          ),
          priceStatus: 'available',
          realm: 'Vorn',
          note: 'Player-observed sources need 3 agreeing installs; game-file sources are unconfirmed. sourceKnown=false means no known source, not proof the item is unobtainable. Auction prices are cached unit prices in copper.',
        })),
      readGearCandidates: (_session, args) =>
        Effect.sync(() => {
          const found = args.itemIds
            .map((id) => lootItems[id])
            .filter((entry) => entry !== undefined);
          return {
            status: 'available',
            data: {
              status: 'available',
              items: found.filter((entry) => entry.kind === 'item').map((entry) => entry.reading),
              other: found.filter((entry) => entry.kind === 'other').map((entry) => entry.reading),
            },
          };
        }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(inspectionResults.gear_candidates)),
          Effect.mapError((cause) => new HostError({ cause })),
        ),
    });
    const engineScope = Effect.runSync(Scope.make());
    const engine = Effect.runSync(
      make(
        agentLayer.pipe(
          Layer.provide(SessionHistory.layer.pipe(Layer.provide(MemoryHistory.layer))),
          Layer.provide(Layer.succeed(Game.Service, gameAccess)),
          Layer.provide(
            Layer.succeed(Memory.Service, {
              characterKey: () => Effect.succeed('eval-character'),
              read: () => Effect.succeed([]),
              update: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(Layer.succeed(EngineConfig, config)),
          Layer.provide(Layer.succeed(ModelHost, evalModelHost(bridge))),
          Layer.provide(ToolPorts.unavailable(evalRefusal)),
          Layer.provide(McpTools.layer([Everloot.profile])),
          Layer.provide(
            bridge.capabilitiesFile === undefined
              ? AgentCapabilities.layer
              : AgentCapabilities.layerFromFile(() => bridge.capabilitiesFile),
          ),
          Layer.provide(AgentConfig.layer.pipe(Layer.orDie)),
          Layer.provide(NodeFileSystem.layer),
          Layer.provideMerge(Logger.layer([])),
        ),
      ).pipe(Scope.provide(engineScope)),
    );
    try {
      const timeout = AbortSignal.timeout(300_000);
      const turn = engine.send(
        engine.newSessionId(),
        playerMessage(input.question),
        signal ? AbortSignal.any([signal, timeout]) : timeout,
        'eval',
      );
      const events: TranscriptEvent[] = [
        { type: 'message', role: 'user', content: input.question },
      ];
      const texts: string[] = [];
      const chat: Parameters<typeof recordContextUsage>[0] = {};
      let steps = 0;
      for await (const event of turn.events) {
        const { type, data } = event;
        if (type === 'content.completed' && data.kind === 'text') {
          const content = String(data.value);
          texts.push(content);
          events.push({ type: 'message', role: 'assistant', content });
        } else if (type === 'call.requested') {
          const args = toJsonValue(data.input);
          events.push({
            type: 'tool_call',
            id: String(data.callId),
            name: decodeCapability(data.capability).name,
            arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : undefined,
          });
        } else if (type === 'call.settled') {
          events.push({
            type: 'tool_result',
            toolCallId: String(data.callId),
            content: toJsonValue(data.output),
            error: data.outcome === 'failed' ? decodeFailure(data.error) : undefined,
          });
        } else if (type === 'usage.recorded') {
          steps++;
          recordContextUsage(chat, event);
        }
      }
      const result = await turn.result;
      const report = {
        events,
        output: { reply: texts.join('\n\n') },
        usage: chat.usage && {
          inputTokens: chat.usage.inputTokens,
          outputTokens: chat.usage.outputTokens,
        },
        artifacts: { steps },
      };
      if (result.status !== 'completed') {
        const error = new Error(result.error?.message ?? `Turn ${result.status}`);
        throw attachHarnessRunToError(
          error,
          normalizeHarnessRun(input, { ...report, errors: [error] }),
        );
      }
      return report;
    } finally {
      await Effect.runPromise(Scope.close(engineScope, Exit.void));
    }
  },
});
