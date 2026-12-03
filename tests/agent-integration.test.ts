import { expect, it } from '@effect/vitest';
import {
  Cause,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Path,
  Schema,
  Stream,
} from 'effect';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import * as Game from '@wisp/agent/contract/game';
import * as Memory from '@wisp/agent/contract/memory';
import { AgentCapabilities, AgentConfig } from '@wisp/agent/config';
import { Everloot, McpTools } from '@wisp/agent/mcp';
import { createServer } from 'node:http';
import { ModelHost } from '@wisp/agent/contract/agent-rpc';
import {
  make,
  layer as agentLayer,
  EngineConfig,
  HostError,
  MemoryHistory,
  SessionHistory,
} from '@wisp/agent/engine';
import * as ReplyPresentation from '@wisp/agent/contract/reply-presentation';
import * as ToolPorts from '@wisp/agent/contract/tool-ports';
import type { EngineEvent, TurnInput } from '@wisp/agent/engine';
import { defaultCapabilities } from '@wisp/protocol/capabilities';
import { newChat } from '@wisp/server/chat-lifecycle';
import { applyEvent } from '@wisp/server/events';
import { ReplyProjection } from '@wisp/server/reply-projection';
import { make as makeTurnReply } from '@wisp/server/reply-turn';
import type { TurnReply } from '@wisp/server/reply-turn';
import { initialSession, make as makeSession, SessionState } from '@wisp/server/session';
import { turnInput } from '@wisp/server/context';
import { rebuildHistory } from '../apps/server/src/chat/history.ts';
import { replyContent } from '../apps/server/src/chat/replies/content.ts';
import { defined } from './support.ts';

type Item = Record<string, unknown>;
/** A Responses API output item the offline model streams back. */
type OutputItem =
  | {
      id: string;
      type: 'function_call';
      call_id: string;
      status: 'completed';
      name: string;
      arguments: string;
    }
  | {
      id: string;
      type: 'message';
      role: 'assistant';
      status: 'completed';
      content: [{ type: 'output_text'; text: string; annotations: never[] }];
    };

/** The fields of a Responses API request that these checks read. */
const ModelRequest = Schema.fromJsonString(
  Schema.Struct({
    store: Schema.optional(Schema.Boolean),
    safety_identifier: Schema.optional(Schema.Unknown),
    tools: Schema.Array(Schema.Struct({ name: Schema.optional(Schema.String) })),
    input: Schema.Array(
      Schema.Struct({
        type: Schema.optional(Schema.String),
        role: Schema.optional(Schema.String),
        call_id: Schema.optional(Schema.String),
        content: Schema.optional(Schema.Unknown),
        output: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
);
const decodeModelRequest = Schema.decodeUnknownEffect(ModelRequest);
const ToolSearchResults = Schema.fromJsonString(
  Schema.Struct({ results: Schema.Array(Schema.Struct({ name: Schema.optional(Schema.String) })) }),
);

/** Posts a model request to the offline model server, with its token. */
function post(url: string, headers: Headers, body: string, signal: AbortSignal) {
  const authorized = new Headers(headers);
  authorized.set('authorization', 'Bearer offline-token');
  return fetch(url, { method: 'POST', headers: authorized, body, signal });
}

it.live(
  'the in-process agent and AI SDK middleware complete offline streamed turns',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: 'wisp-agent-integration-',
      });
      const flags = path.join(root, 'capabilities.json');
      yield* fs.writeFileString(
        flags,
        JSON.stringify({
          enabled: {
            ...Object.fromEntries(
              defaultCapabilities().map((capability) => [capability.id, false]),
            ),
            'mcp:everloot': false,
            'tool:get_settings': true,
            'tool:get_quest': true,
            'tool:query_character': true,
          },
        }),
      );
      /** The model request bodies, in the order the offline model received them. */
      const requests: string[] = [];
      const toolCalls: unknown[] = [];
      const trace: unknown[] = [];
      let activeReply: TurnReply['Service'] | undefined;
      const text = 'Offline integration passed.';
      const model = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
        }
        if (req.headers.authorization !== 'Bearer offline-token') {
          res.writeHead(401).end();
          return;
        }
        requests.push(body);
        const count = requests.length;
        const presentation = {
          nodes: [
            {
              id: 'comparison',
              kind: 'comparison',
              unit: 'DPS',
              items: [
                { id: 'a', label: 'A', value: 10 },
                { id: 'b', label: 'B', value: 20 },
              ],
            },
          ],
          references: { nova: { kind: 'spell', id: 122, label: 'Nova' } },
        };
        const plannedCalls: Record<number, { name: string; input: unknown }> = {
          2: { name: 'skill', input: { name: 'settings' } },
          3: { name: 'tool_search', input: { query: 'wow__get_settings' } },
          4: {
            name: 'tool_call',
            input: { name: 'wow__get_settings', input: {} },
          },
          7: { name: 'skill', input: { name: 'missing-skill' } },
          9: {
            name: 'tool_call',
            input: { name: 'wow__update_settings', input: {} },
          },
          11: { name: 'wisp__present_ui', input: presentation },
          12: {
            name: 'wisp__present_ui',
            input: {
              references: {
                nova: { kind: 'spell', id: 116, label: 'Frostbolt' },
              },
            },
          },
          13: {
            name: 'wisp__present_ui',
            input: {
              references: {
                frostbolt: { kind: 'spell', id: 116, label: 'Frostbolt' },
              },
            },
          },
          15: {
            name: 'tool_call',
            input: { name: 'questie__get_quest', input: { questId: 166 } },
          },
        };
        const call = plannedCalls[count];
        const output: OutputItem[] = [];
        const message = (value: string): OutputItem => ({
          id: 'message-' + count,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: value, annotations: [] }],
        });
        if (count === 11) {
          output.push(message('Antes de la comparación.\n\n~~~text\n[[ref:example]]\n~~~\n\n'));
        }
        if (call) {
          output.push({
            id: 'tool-item-' + count,
            type: 'function_call',
            call_id: 'tool-call-' + count,
            status: 'completed',
            name: call.name,
            arguments: JSON.stringify(call.input),
          });
        } else {
          output.push(message(count === 14 ? '\n\nDespués de la comparación.' : text));
        }
        const events: Item[] = [
          {
            type: 'response.created',
            response: {
              id: 'response-' + count,
              model: 'offline-test',
              created_at: 1,
            },
          },
        ];
        for (const [index, item] of output.entries()) {
          events.push({
            type: 'response.output_item.added',
            output_index: index,
            item:
              item.type === 'function_call' ? { ...item, arguments: '' } : { ...item, content: [] },
          });
          if (item.type === 'function_call') {
            events.push({
              type: 'response.function_call_arguments.delta',
              item_id: item.id,
              output_index: index,
              delta: item.arguments,
            });
            events.push({
              type: 'response.function_call_arguments.done',
              item_id: item.id,
              output_index: index,
              arguments: item.arguments,
            });
          } else {
            const value = item.content[0].text;
            events.push({
              type: 'response.output_text.delta',
              item_id: item.id,
              output_index: index,
              delta: value,
            });
            events.push({
              type: 'response.output_text.done',
              item_id: item.id,
              output_index: index,
              text: value,
            });
          }
          events.push({
            type: 'response.output_item.done',
            output_index: index,
            item,
          });
        }
        events.push({
          type: 'response.completed',
          response: {
            id: 'response-' + count,
            model: 'offline-test',
            created_at: 1,
            output,
            usage: { input_tokens: 20, output_tokens: 10 },
          },
        });
        res
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .end(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
      });
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          model.listen(0, '127.0.0.1', () => resume(Effect.void));
        }),
        () => Effect.callback<void>((resume) => void model.close(() => resume(Effect.void))),
      );
      const address = model.address();
      if (address === null || typeof address === 'string') {
        return yield* Effect.die(new Error('The offline model server has no TCP port'));
      }
      const origin = 'http://127.0.0.1:' + address.port;
      const history = yield* MemoryHistory.make;
      const gameAccess = Game.Service.of({
        ...Game.unavailableGameAccess,
        readSettings: (agentSession, args) =>
          Effect.sync(() => {
            toolCalls.push({
              agentSession,
              inspection: { kind: 'settings', args },
            });
            return {
              status: 'available' as const,
              data: { applications: [], options: [], verified: true },
            };
          }),
        readQuestieQuest: (agentSession, args) =>
          Effect.sync(() => {
            toolCalls.push({
              agentSession,
              inspection: { kind: 'questie_quest', args },
            });
            return {
              status: 'available',
              data: {
                status: 'available',
                questId: 166,
                data: { name: 'The Defias Brotherhood' },
                reference: { kind: 'quest', id: 166 },
              },
            } as const;
          }),
      });
      const engine = yield* make(
        agentLayer.pipe(
          Layer.provide(
            SessionHistory.layer.pipe(
              Layer.provide(Layer.succeed(SessionHistory.HistoryStore, history)),
            ),
          ),
          Layer.provide(Layer.succeed(Game.Service, gameAccess)),
          Layer.provide(
            Layer.succeed(Memory.Service, {
              characterKey: () => Effect.succeed(null),
              read: () => Effect.succeed([]),
              update: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(Layer.succeed(EngineConfig, {})),
          // The chat's model, whose requests reach the offline model server.
          Layer.provide(
            Layer.succeed(
              ModelHost,
              ModelHost.of({
                selected: () =>
                  Effect.succeed({
                    model: 'offline-test',
                    effort: 'provider-default',
                    contextWindow: 128000,
                  }),
                send: ({ path, headers, body }) =>
                  Effect.tryPromise({
                    try: (signal) => post(origin + path, headers, body, signal),
                    catch: (cause) => new HostError({ cause }),
                  }),
              }),
            ),
          ),
          // Presentations reach the reply of the running turn, as the server's do.
          Layer.provide(
            Layer.succeed(
              ReplyPresentation.Service,
              ReplyPresentation.Service.of({
                present: (_session, callId, presentation) =>
                  Effect.suspend(() =>
                    activeReply
                      ? activeReply.accept(callId, presentation)
                      : Effect.die('No turn is running'),
                  ).pipe(Effect.mapError((cause) => new HostError({ cause }))),
              }),
            ),
          ),
          Layer.provide(
            ToolPorts.unavailable(() => new HostError({ cause: Error('No host for this tool') })),
          ),
          Layer.provide(McpTools.layer([Everloot.profile])),
          Layer.provide(AgentCapabilities.layerFromFile(() => flags)),
          Layer.provide(
            AgentConfig.layer.pipe(
              Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Layer.orDie,
            ),
          ),
          Layer.provide(NodeFileSystem.layer),
          Layer.provideMerge(Logger.layer([])),
        ),
      );
      const session = engine.newSessionId();
      /** Runs a turn to its end, giving `onEvent` each event; fails when the turn does. */
      const send = (
        input: TurnInput,
        onEvent: (event: EngineEvent) => Effect.Effect<void> = () => Effect.void,
      ) =>
        engine
          .send(session, input, 'chat')
          .pipe(Stream.runForEach(onEvent), Effect.timeout('15 seconds'));
      /** The `i`th model request; fails the turn when there is none or it has another shape. */
      const request = (i: number) => decodeModelRequest(requests[i]);
      const names = (i: number) =>
        Effect.map(request(i), ({ tools }) => tools.map((tool) => tool.name));
      const output = (i: number, callId: string) =>
        Effect.map(
          request(i),
          ({ input }) =>
            input.find((item) => item.type === 'function_call_output' && item.call_id === callId)
              ?.output,
        );
      yield* Effect.gen(function* () {
        let chat = newChat('offline', 'test');
        const input = turnInput(
          'What quest should I do next?',
          {
            capturedAt: 100,
            sections: {
              quests: {
                status: 'available',
                data: {
                  quests: [
                    {
                      id: 1492,
                      title: 'Ratchet delivery',
                      complete: true,
                      objectives: [],
                    },
                  ],
                  count: 1,
                  truncated: false,
                },
              },
            },
          },
          chat,
        );
        const projection = new ReplyProjection();
        yield* send(input, (event) =>
          Effect.sync(() => {
            if (event.type.startsWith('content.')) {
              trace.push(event);
            }
            chat = applyEvent(chat, event, projection, Date.now()).chat;
          }),
        );
        projection.flush(Date.now(), true);
        expect(chat.messages.map((message) => message.text)).toContain(text);
        expect(requests).toHaveLength(1);
        expect(chat.title).toBe('New conversation');
        expect(chat.titleGenerated).not.toBe(true);
        expect(requests[0]).not.toContain('Ratchet delivery');
        expect(requests[0]).not.toContain('Allowed kinds and fields');
        expect(requests[0]).not.toContain('To change a setting:');
        const firstTools = yield* names(0);
        for (const tool of [
          'skill',
          'tool_search',
          'tool_call',
          'wisp__present_ui',
          'wow__query_character',
        ]) {
          expect(firstTools).toContain(tool);
        }
        expect(
          (yield* Effect.forEach(requests, (body) => decodeModelRequest(body))).every(
            (request) => request.store === false && !('safety_identifier' in request),
          ),
        ).toBe(true);

        let settingsChat = newChat('settings', 'test');
        const settingsProjection = new ReplyProjection();
        let settingsRunningLabel: string | undefined;
        yield* send(
          turnInput('Load the settings skill and search its tools', undefined, {
            ...chat,
            titleGenerated: true,
          }),
          (event) =>
            Effect.sync(() => {
              settingsChat = applyEvent(settingsChat, event, settingsProjection, Date.now()).chat;
              const tool = settingsChat.activity.find(
                (entry) => entry.name === 'wow__get_settings',
              );
              if (tool?.status === 'running') {
                settingsRunningLabel = tool.label;
              }
            }),
        );
        expect(settingsRunningLabel).toBe('Reading settings');
        expect(
          settingsChat.messages.find((entry) => entry.tool?.name === 'wow__get_settings'),
        ).toMatchObject({
          text: 'Read settings',
          tool: { status: 'completed' },
        });
        // Meta tools are not player-facing activity.
        expect(settingsChat.activity.map((entry) => entry.name)).toEqual(['wow__get_settings']);
        expect(requests).toHaveLength(5);
        // The skill arrives as a tool result, never as system instructions.
        expect(requests[2]).toContain('Settings capabilities:');
        const systemInput = (yield* request(2)).input.filter(
          (message) => message.role === 'system' || message.role === 'developer',
        );
        expect(systemInput.length).toBeGreaterThan(0);
        expect(JSON.stringify(systemInput)).not.toContain('To change a setting:');
        const searchResults = yield* Schema.decodeUnknownEffect(ToolSearchResults)(
          yield* output(3, 'tool-call-3'),
        );
        expect(searchResults.results.map((entry) => entry.name)).toContain('wow__get_settings');
        // A disabled capability is neither searchable nor callable.
        expect(searchResults.results.map((entry) => entry.name)).not.toContain(
          'wow__update_settings',
        );
        // The request's tool list never changes, so the provider can reuse its cache.
        for (let i = 1; i < 5; i++) {
          expect(yield* names(i)).toEqual(firstTools);
        }
        expect(yield* names(4)).not.toContain('wow__get_settings');
        expect(toolCalls).toMatchObject([{ inspection: { kind: 'settings' } }]);
        expect(JSON.parse(String(yield* output(4, 'tool-call-4')))).toMatchObject({
          status: 'available',
          data: { verified: true },
        });

        // Skill instructions remain in history across turns.
        yield* send(turnInput('Continue', undefined, { ...chat, titleGenerated: true }));
        expect(requests).toHaveLength(6);
        expect(requests[5]).toContain('Settings capabilities:');

        // A failed activation enables nothing.
        yield* send(
          turnInput('Load a missing skill', undefined, {
            ...chat,
            titleGenerated: true,
          }),
        );
        expect(requests).toHaveLength(8);
        expect(String(yield* output(7, 'tool-call-7'))).toContain('"missing-skill" not found');

        // Capability switches reject a direct deferred call too.
        yield* send(
          turnInput('Try a disabled tool', undefined, {
            ...chat,
            titleGenerated: true,
          }),
        );
        expect(requests).toHaveLength(10);
        expect(String(yield* output(9, 'tool-call-9'))).toContain('Unknown or disabled tool');
        expect(toolCalls).toHaveLength(1);

        const richInput = turnInput('Mostrá una comparación entre dos párrafos', undefined, {
          ...chat,
          titleGenerated: true,
        });
        chat = {
          ...chat,
          messages: [
            ...chat.messages,
            {
              id: 'rich-user',
              role: 'user',
              text: 'Mostrá una comparación entre dos párrafos',
            },
          ],
        };
        // The turn's reply on a session of its own, as the turn runner builds it.
        const richSession = yield* makeSession(initialSession([chat]));
        const richReply = yield* makeTurnReply(chat).pipe(
          Effect.provideService(SessionState, richSession),
        );
        activeReply = richReply;
        const richEvents: { type: string; data: Record<string, unknown> }[] = [];
        yield* send(richInput, (event) => {
          richEvents.push({ type: event.type, data: { ...event.data } });
          trace.push(event);
          return Effect.asVoid(richReply.apply(event));
        });
        yield* richReply.finish;
        yield* richReply.flush(true);
        const richChat = yield* richReply.chat;
        expect(requests).toHaveLength(14);
        const reply = defined(richChat.messages.at(-1), 'The rich turn ends with a reply');
        expect(reply.parts).toEqual([
          {
            type: 'text',
            text: 'Antes de la comparación.\n\n~~~text\n[[ref:example]]\n~~~\n\n',
          },
          { type: 'ui', id: 'comparison' },
          { type: 'text', text: '\n\nDespués de la comparación.' },
        ]);
        expect(reply.ui?.[0]?.kind).toBe('comparison');
        expect(replyContent(reply)?.text).toContain('~~~text\n[[ref:example]]\n~~~');
        expect(reply.references).toMatchObject({
          nova: { id: 122 },
          frostbolt: { id: 116 },
        });
        expect(richChat.activity.some((entry) => entry.name === 'wisp__present_ui')).toBe(false);
        expect(richChat.messages.some((entry) => entry.tool?.name === 'wisp__present_ui')).toBe(
          false,
        );
        const richMessages = richChat.messages.slice(
          richChat.messages.findIndex((message) => message.id === 'rich-user'),
        );
        const restored = rebuildHistory(
          { ...richChat, messages: richMessages },
          richEvents,
          Date.now(),
        );
        const restoredReply = restored?.at(-1);
        expect(restoredReply && replyContent(restoredReply)).toEqual(replyContent(reply));
        // The model sees an acknowledgement, not another copy of the panel.
        expect(JSON.parse(String(yield* output(11, 'tool-call-11')))).toEqual({
          accepted: true,
        });
        expect(String(yield* output(12, 'tool-call-12'))).toContain(
          'already identifies something else',
        );
        expect(JSON.parse(String(yield* output(13, 'tool-call-13')))).toEqual({
          accepted: true,
        });

        let questChat = newChat('quest', 'test');
        const questProjection = new ReplyProjection();
        let runningLabel: string | undefined;
        yield* send(
          turnInput('Read the details for quest 166', undefined, {
            ...questChat,
            titleGenerated: true,
          }),
          (event) =>
            Effect.sync(() => {
              questChat = applyEvent(questChat, event, questProjection, Date.now()).chat;
              const tool = questChat.activity.find((entry) => entry.name === 'questie__get_quest');
              if (tool?.status === 'running') {
                runningLabel = tool.label;
              }
            }),
        );
        expect(runningLabel).toBe('Reading details for quest #166');
        const questMessage = questChat.messages.find(
          (entry) => entry.tool?.name === 'questie__get_quest',
        );
        expect(questMessage).toMatchObject({
          text: 'Read quest details for “The Defias Brotherhood”',
          tool: { inputPreview: '{"questId":166}' },
        });
        expect(questMessage?.tool?.resultPreview).toContain('The Defias Brotherhood');
        // Every turn's model history persists for the next one.
        expect(JSON.stringify(yield* history.entries(session))).toContain(text);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.forEach(requests, (body) =>
            decodeModelRequest(body).pipe(
              Effect.map(({ tools }) => tools.map((tool) => tool.name)),
              Effect.orElseSucceed(() => null),
            ),
          ).pipe(
            Effect.flatMap((modelTools) =>
              Effect.die(
                new Error(
                  'Offline agent integration failed: ' +
                    JSON.stringify(trace) +
                    '\nModel tools: ' +
                    JSON.stringify(modelTools),
                  { cause: Cause.squash(cause) },
                ),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
  100_000,
);
