import { assert, describe, expect, it } from '@effect/vitest';
import {
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Path,
  References,
  Schema,
  Stream,
} from 'effect';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import * as Game from '../src/contract/game.ts';
import * as Memory from '../src/contract/memory.ts';
import * as AgentConfig from '../src/config/agent-config.ts';
import * as Capabilities from '../src/config/capabilities.ts';
import * as Mcp from '../src/integrations/mcp/tools.ts';
import * as Everloot from '../src/integrations/mcp/everloot.ts';
import * as ToolPorts from '../src/contract/tool-ports.ts';
import { createServer } from 'node:http';
import { defaultCapabilities } from '@wisp/protocol/capabilities';
import { ModelHost } from '../src/contract/agent-rpc.ts';
import { evalModelHost } from '../evals/runtime/model-host.ts';
import {
  compactionSplit,
  make,
  layer as agentLayer,
  EngineConfig,
  HistoryError,
  HostError,
  SessionHistory,
  searchTools,
  type EngineEvent,
  type Entry,
  type TurnInput,
} from '../src/engine.ts';
import * as MemoryHistory from '../src/session/memory-history.ts';
import { anyOf, defined, objectContaining } from './support.ts';

type Item = Record<string, unknown>;
const outputText = Schema.decodeUnknownSync(
  Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) }),
);
const decodeItem = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeTools = Schema.decodeUnknownSync(
  Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
);
const toolCall = (count: number, name: string, input: unknown): Item => ({
  id: 'tool-item-' + count,
  type: 'function_call',
  call_id: 'tool-call-' + count,
  status: 'completed',
  name,
  arguments: JSON.stringify(input),
});
const message = (count: number, text: string): Item => ({
  id: 'message-' + count,
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

// An OpenAI Responses stream with one output item.
function streamed(count: number, item: Item) {
  const body =
    item.type === 'function_call'
      ? [
          {
            type: 'response.function_call_arguments.delta',
            item_id: item.id,
            output_index: 0,
            delta: item.arguments,
          },
        ]
      : [
          {
            type: 'response.output_text.delta',
            item_id: item.id,
            output_index: 0,
            delta: defined(outputText(item).content[0]).text,
          },
        ];
  const response = { id: 'response-' + count, model: 'offline-test', created_at: 1 };
  return [
    { type: 'response.created', response },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: item.type === 'function_call' ? { ...item, arguments: '' } : { ...item, content: [] },
    },
    ...body,
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: { ...response, output: [item], usage: { input_tokens: 20, output_tokens: 10 } },
    },
  ]
    .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
    .join('');
}

/** How a turn ended, as a test reads it. */
type TurnStatus = 'completed' | 'failed' | 'cancelled';

/**
 * An engine on the given model plan, its log in memory and its model served by
 * a local HTTP server, as the eval bridge serves it. The server, the files and
 * the engine close with the test's scope.
 */
const fixture = Effect.fnUntraced(function* (
  plan: (count: number, request: Item) => Item | undefined,
  contextWindow?: number,
  options: {
    appendFails?: (count: number) => boolean;
    beforeAppend?: (entries: readonly Entry[]) => Effect.Effect<void>;
    logging?: Layer.Layer<never>;
    /** Game reads answer after this long, for a turn stopped while a tool runs. */
    inspectDelayMs?: number;
  } = {},
) {
  let appends = 0;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'wisp-engine-' });
  const flags = path.join(root, 'capabilities.json');
  yield* fs.writeFileString(
    flags,
    JSON.stringify({
      enabled: {
        ...Object.fromEntries(defaultCapabilities().map((capability) => [capability.id, false])),
        'mcp:everloot': false,
        'tool:get_settings': true,
        'tool:query_character': true,
      },
    }),
  );
  const requests: Item[] = [];
  const inspections: Item[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    if (req.headers.authorization !== 'Bearer offline-token') {
      res.writeHead(401).end();
      return;
    }
    const json = (value: unknown) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url?.startsWith('/session-model?')) {
      json({ model: 'offline-test', effort: 'provider-default', contextWindow });
    } else {
      const request = decodeItem(body);
      requests.push(request);
      const item = plan(requests.length, request);
      if (!item) {
        // A request the provider rejects, which the AI SDK does not retry.
        res
          .writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'Rejected', type: 'invalid_request_error' } }));
      } else if (request.stream) {
        res
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .end(streamed(requests.length, item));
      } else {
        json({
          id: 'response-' + requests.length,
          model: 'offline-test',
          created_at: 1,
          output: [item],
          usage: { input_tokens: 20, output_tokens: 10 },
        });
      }
    }
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, '127.0.0.1', () => resume(Effect.void));
    }),
    () => Effect.sync(() => server.close()),
  );
  const address = server.address();
  assert(address !== null && typeof address === 'object', 'The server listens on a port');
  const origin = 'http://127.0.0.1:' + address.port;
  // An in-memory log with the bridge store's rules: entries stay, compactions are entries.
  const memory = yield* MemoryHistory.make;
  const store = SessionHistory.HistoryStore.of({
    ...memory,
    append: (session, entries, model) =>
      Effect.gen(function* () {
        if (options.appendFails?.(++appends)) {
          return yield* new HistoryError({
            operation: 'append',
            cause: Error('The disk is full.'),
          });
        }
        if (options.beforeAppend) yield* options.beforeAppend(entries);
        yield* memory.append(session, entries, model);
      }),
  });
  const messagesOf = (session: string) =>
    Effect.map(memory.entries(session), (entries) =>
      entries.filter(({ entry }) => entry.type !== 'compaction'),
    );
  const compactionsOf = (session: string) =>
    Effect.map(memory.entries(session), (entries) =>
      entries.filter(({ entry }) => entry.type === 'compaction'),
    );
  const gameAccess = Game.Service.of({
    ...Game.unavailableGameAccess,
    readSettings: (agentSession, args) =>
      Effect.gen(function* () {
        inspections.push({ agentSession, inspection: { kind: 'settings', args } });
        if (options.inspectDelayMs) yield* Effect.sleep(options.inspectDelayMs);
        return {
          status: 'available' as const,
          data: { applications: [], options: [], verified: true },
        };
      }),
  });
  const engine = yield* make(
    agentLayer.pipe(
      Layer.provide(
        SessionHistory.layer.pipe(Layer.provide(Layer.succeed(SessionHistory.HistoryStore, store))),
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
      // The test server answers the model routes over HTTP, as the eval bridge does.
      Layer.provide(Layer.succeed(ModelHost, evalModelHost({ origin, token: 'offline-token' }))),
      Layer.provide(
        ToolPorts.unavailable(() => new HostError({ cause: Error('No host for this tool') })),
      ),
      Layer.provide(Mcp.layer([Everloot.profile])),
      Layer.provide(Capabilities.layerFromFile(() => flags)),
      Layer.provide(
        AgentConfig.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          Layer.orDie,
        ),
      ),
      Layer.provide(NodeFileSystem.layer),
      Layer.provideMerge(options.logging ?? Logger.layer([])),
    ),
  );
  /**
   * Runs a turn to its end, or until `stop` completes, which interrupts it,
   * and reads its events and how it ended.
   */
  const send = Effect.fnUntraced(function* (
    session: string,
    input: string | TurnInput,
    onEvent: (event: EngineEvent) => Effect.Effect<void> = () => Effect.void,
    stop: Effect.Effect<void> = Effect.never,
  ) {
    const events: EngineEvent[] = [];
    let stopped = false;
    const exit = yield* engine
      .send(session, typeof input === 'string' ? { text: input } : input, 'chat')
      .pipe(
        Stream.interruptWhen(
          Effect.andThen(
            stop,
            Effect.sync(() => (stopped = true)),
          ),
        ),
        Stream.runForEach((event) => {
          events.push(event);
          return onEvent(event);
        }),
        Effect.timeout('30 seconds'),
        Effect.exit,
      );
    const status: TurnStatus = Exit.isFailure(exit)
      ? 'failed'
      : stopped
        ? 'cancelled'
        : 'completed';
    return { events, status, exit };
  });
  return {
    engine,
    send,
    requests,
    inspections,
    append: store.append,
    entries: memory.entries,
    has: memory.has,
    messagesOf,
    compactionsOf,
    session: memory.session,
  };
});

/** The engine's fixture with the Node file system it writes its capability flags to. */
const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const userEntry = (text: string): Entry => ({ type: 'user', content: [{ type: 'text', text }] });
const assistantEntry = (text: string): Entry => ({
  type: 'assistant',
  content: [{ type: 'text', text }],
  time: { created: 0 },
});

const toolNames = (request: Item) => decodeTools(request).tools.map((tool) => tool.name);

describe('the engine', () => {
  it.live(
    'skills, deferred tools and history run through bridge events with a stable tool list',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture((count) =>
          count === 1
            ? toolCall(count, 'skill', { name: 'settings' })
            : count === 2
              ? toolCall(count, 'tool_search', { query: 'settings addons cvars' })
              : count === 3
                ? toolCall(count, 'tool_call', { name: 'wow__get_settings', input: {} })
                : count === 4
                  ? message(count, 'Offline integration passed.')
                  : count === 5
                    ? toolCall(count, 'wisp__skip_tip', {})
                    : message(count, 'Should not be reached.'),
        );
        const session = f.engine.newSessionId();
        const first = yield* f.send(session, 'Which addons do I have?');
        expect(first.status).toBe('completed');

        // Deferred tools stay behind tool_search/tool_call, so the list never changes.
        const tools = toolNames(defined(f.requests[0]));
        expect(tools).toEqual(
          expect.arrayContaining(['tool_search', 'tool_call', 'skill', 'wisp__present_ui']),
        );
        expect(tools).not.toContain('wow__get_settings');
        expect(f.requests.slice(0, 4).map(toolNames)).toEqual(Array(4).fill(tools));
        expect(JSON.stringify(defined(f.requests[1]).input)).toContain('To change a setting');
        expect(JSON.stringify(defined(f.requests[2]).input)).toContain('wow__get_settings');
        // The tool reached the bridge under this session, with schema defaults applied.
        expect(f.inspections).toEqual([
          expect.objectContaining({
            agentSession: session,
            inspection: objectContaining({ kind: 'settings' }),
          }),
        ]);

        // A deferred call is reported as the tool it ran; meta tools are control calls.
        const requested = first.events
          .filter((event) => event.type === 'call.requested')
          .map((event) => event.data.capability);
        expect(requested).toEqual([
          expect.objectContaining({ name: 'skill', kind: 'control' }),
          expect.objectContaining({ name: 'tool_search', kind: 'control' }),
          { name: 'wow__get_settings', label: 'Reading settings', kind: 'tool' },
        ]);
        expect(first.events).toContainEqual({
          type: 'call.settled',
          data: objectContaining({
            callId: 'tool-call-3',
            outcome: 'completed',
            label: 'Read settings',
          }),
        });
        expect(first.events).toContainEqual({
          type: 'content.completed',
          data: objectContaining({ kind: 'text', value: 'Offline integration passed.' }),
        });
        expect(first.events.filter((event) => event.type === 'usage.recorded')).toHaveLength(4);
        // The session belongs to its chat, and each model step's tokens add to its totals.
        expect(yield* f.session(session)).toMatchObject({
          chatId: 'chat',
          inputTokens: 80,
          outputTokens: 40,
        });

        // The next turn resends the stored history, tool calls included, and an
        // endsTurn tool finishes it without another model step.
        const second = yield* f.send(session, 'Any tip?');
        expect(second.status).toBe('completed');
        expect(f.requests).toHaveLength(5);
        const history = JSON.stringify(defined(f.requests[4]).input);
        expect(history).toContain('Which addons do I have?');
        expect(history).toContain('tool-call-3');
        expect(history).toContain('Offline integration passed.');
        // Each step is one assistant entry, its tool calls carrying their results.
        const messages = yield* f.messagesOf(session);
        expect(messages.map(({ entry }) => entry.type)).toEqual([
          'user',
          'assistant',
          'assistant',
          'assistant',
          'assistant',
          'user',
          'assistant',
        ]);
        expect(defined(messages[3]).entry).toMatchObject({
          type: 'assistant',
          finish: 'tool-calls',
          tokens: { input: 20, output: 10 },
          content: [
            {
              type: 'tool',
              id: 'tool-call-3',
              name: 'tool_call',
              state: { status: 'completed', input: { name: 'wow__get_settings' } },
            },
          ],
        });
        expect(defined(messages.at(-1)).entry).toMatchObject({
          type: 'assistant',
          content: [{ type: 'tool', name: 'wisp__skip_tip', state: { status: 'completed' } }],
        });

        yield* f.engine.end(session);
        expect(yield* f.has(session)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(platform)),
    60_000,
  );

  it.live(
    'a long history is compacted into a summary before the turn',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture(
          (count, request) =>
            message(
              count,
              request.stream ? 'Answer after compaction.' : 'Summary of the quest plan.',
            ),
          2000,
        );
        const session = f.engine.newSessionId();
        const turns: Entry[] = [];
        for (let index = 0; index < 6; index++) {
          turns.push(userEntry('Question ' + index + ' ' + 'x'.repeat(1500)));
          turns.push(assistantEntry('Answer ' + index));
        }
        yield* f.append(session, turns, 'gpt-test');
        const { events, status } = yield* f.send(session, 'Next question');
        expect(status).toBe('completed');
        expect(events.map((event) => event.type)).toEqual(
          expect.arrayContaining(['context.started', 'context.settled']),
        );
        expect(defined(events.find((event) => event.type === 'context.settled')).data).toEqual({
          kind: 'compaction',
          outcome: 'completed',
        });
        // The compaction is a log entry: every message stays, this turn's included.
        expect(yield* f.compactionsOf(session)).toEqual([
          {
            entry: { type: 'compaction', keptFrom: 4, summary: 'Summary of the quest plan.' },
            model: anyOf(String),
          },
        ]);
        const stored = yield* f.messagesOf(session);
        expect(stored).toHaveLength(14);
        expect(defined((yield* f.entries(session))[12]).entry.type).toBe('compaction');
        expect(JSON.stringify(stored)).toContain('Question 1 ');
        expect(JSON.stringify(stored.at(-1))).toContain('Answer after compaction.');
        // The model reads the summary, then the four most recent turns.
        const sent = JSON.stringify(defined(f.requests.at(-1)).input);
        expect(sent).toContain('<conversation_summary>');
        expect(sent).toContain('Summary of the quest plan.');
        expect(sent).toContain('Question 2');
        expect(sent).not.toContain('Question 1 ');
      }).pipe(Effect.scoped, Effect.provide(platform)),
    60_000,
  );

  it('compaction keeps whole recent turns and search ranks tool names first', () => {
    const history: Entry[] = Array.from({ length: 10 }, (_, index) =>
      index % 2 ? assistantEntry(String(index)) : userEntry(String(index)),
    );
    const { older, recent } = compactionSplit(history, 2);
    expect(older).toHaveLength(6);
    expect(recent[0]).toEqual(userEntry('6'));
    // Saved memory stays with the player message it was sent with.
    const withMemory: Entry[] = [
      ...history.slice(0, 6),
      { type: 'synthetic', kind: 'memory', text: 'Plays a mage' },
      ...history.slice(6),
    ];
    expect(compactionSplit(withMemory, 2).recent[0]).toMatchObject({ type: 'synthetic' });
    expect(compactionSplit(history.slice(0, 2), 4)).toEqual({
      older: [],
      recent: history.slice(0, 2),
    });
    const tools = [
      {
        name: 'wow__get_settings',
        description: 'Reads addons',
        inputSchema: {},
        run: () => Effect.succeed(0),
      },
      {
        name: 'wow__read_chat',
        description: 'Reads chat settings',
        inputSchema: {},
        run: () => Effect.succeed(0),
      },
    ];
    expect(searchTools(tools, 'settings').map((tool) => tool.name)).toEqual([
      'wow__get_settings',
      'wow__read_chat',
    ]);
    expect(searchTools(tools, 'unrelated')).toEqual([]);
  });

  it.live(
    'a turn that fails after a tool ran keeps that step in the history',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture((count) =>
          count === 1
            ? toolCall(count, 'tool_call', { name: 'wow__get_settings', input: {} })
            : undefined,
        );
        const session = f.engine.newSessionId();
        const turn = yield* f.send(session, 'Which addons do I have?');
        expect(turn.status).toBe('failed');
        expect(f.inspections).toHaveLength(1);
        // The next turn's model sees the settings it already read.
        const messages = yield* f.messagesOf(session);
        expect(messages.map(({ entry }) => entry.type)).toEqual(['user', 'assistant']);
        expect(defined(messages.at(-1)).entry).toMatchObject({
          type: 'assistant',
          content: [{ type: 'tool', id: 'tool-call-1', state: { status: 'completed' } }],
        });
      }).pipe(Effect.scoped, Effect.provide(platform)),
    60_000,
  );

  it.live('cancelling while a completed step is being saved does not repeat the step', () =>
    Effect.gen(function* () {
      const saving = yield* Deferred.make<void>();
      const releaseSave = yield* Deferred.make<void>();
      const stop = yield* Deferred.make<void>();
      const f = yield* fixture(
        (count) => toolCall(count, 'tool_call', { name: 'wow__get_settings', input: {} }),
        undefined,
        {
          beforeAppend: (entries) =>
            entries.some((entry) => entry.type === 'assistant')
              ? Deferred.succeed(saving, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseSave)),
                )
              : Effect.void,
        },
      );
      const session = f.engine.newSessionId();
      const turn = yield* Effect.forkChild(
        f.send(session, 'Check my settings', undefined, Deferred.await(stop)),
      );
      yield* Deferred.await(saving);
      yield* Deferred.succeed(stop, undefined);
      yield* Deferred.succeed(releaseSave, undefined);
      expect((yield* Fiber.join(turn)).status).toBe('cancelled');
      expect(f.requests).toHaveLength(1);
      const assistants = (yield* f.messagesOf(session)).filter(
        ({ entry }) => entry.type === 'assistant',
      );
      expect(assistants).toHaveLength(1);
      expect(assistants[0]?.entry).toMatchObject({
        content: [{ type: 'tool', id: 'tool-call-1', state: { status: 'completed' } }],
      });
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live(
    'cancelling a turn stops the tool loop and settles it as cancelled',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture(
          (count) => toolCall(count, 'tool_call', { name: 'wow__get_settings', input: {} }),
          undefined,
          { inspectDelayMs: 2000 },
        );
        const stop = yield* Deferred.make<void>();
        const session = f.engine.newSessionId();
        const turn = yield* f.send(
          session,
          'Which addons do I have?',
          (event) =>
            event.type === 'call.requested' ? Deferred.succeed(stop, undefined) : Effect.void,
          Deferred.await(stop),
        );
        expect(turn.status).toBe('cancelled');
        expect(turn.events.filter((event) => event.type === 'call.requested')).toHaveLength(1);
        expect(f.requests).toHaveLength(1);
        // The step it stopped is logged, its call as still running.
        expect(defined((yield* f.messagesOf(session)).at(-1)).entry).toMatchObject({
          type: 'assistant',
          finish: 'interrupted',
          content: [
            { type: 'tool', id: 'tool-call-1', name: 'tool_call', state: { status: 'running' } },
          ],
        });
      }).pipe(Effect.scoped, Effect.provide(platform)),
    60_000,
  );

  it.live(
    'a turn whose step cannot be logged fails with the store error',
    () =>
      Effect.gen(function* () {
        const logs: string[] = [];
        const f = yield* fixture(
          (count) =>
            count === 1
              ? toolCall(count, 'tool_call', { name: 'wow__get_settings', input: {} })
              : message(count, 'Should not be reached.'),
          undefined,
          // The player's message logs; the first step does not.
          {
            appendFails: (count) => count === 2,
            logging: Logger.layer([
              Logger.make(({ logLevel, fiber }) => {
                const { event } = fiber.getRef(References.CurrentLogAnnotations);
                if (typeof event === 'string') logs.push(`${logLevel}: ${event}`);
              }),
            ]),
          },
        );
        const turn = yield* f.send(f.engine.newSessionId(), 'Which addons do I have?');
        expect(turn.status).toBe('failed');
        expect(turn.exit).toMatchObject(
          Exit.fail(expect.objectContaining({ _tag: 'TurnFailed', message: 'The disk is full.' })),
        );
        expect(logs).toContain('Warn: agent.turn_failed');
        expect(f.requests).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(platform)),
    60_000,
  );

  it.live(
    'a turn logs its context and the earlier chat apart from what the player wrote',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture((count) => message(count, 'Answer ' + count));
        const session = f.engine.newSessionId();
        const context = [{ name: 'game_context', data: { zone: 'Orgrimmar' } }];
        yield* f.send(session, {
          text: 'Where am I?',
          context,
          history: [{ role: 'user', text: 'Hi' }],
        });
        // The session has a log now, so the chat's earlier messages are not logged again.
        yield* f.send(session, {
          text: 'And now?',
          context,
          history: [{ role: 'user', text: 'Hi' }],
        });
        const messages = yield* f.messagesOf(session);
        expect(
          messages.map(({ entry }) => (entry.type === 'synthetic' ? entry.kind : entry.type)),
        ).toEqual(['context', 'history', 'user', 'assistant', 'context', 'user', 'assistant']);
        expect(defined(messages[2]).entry).toEqual({
          type: 'user',
          content: [{ type: 'text', text: 'Where am I?' }],
        });
        // The model reads each turn as the one tagged message the bridge used to send.
        expect(JSON.stringify(defined(f.requests[1]).input)).toContain(
          JSON.stringify(
            '<game_context>\n{"zone":"Orgrimmar"}\n</game_context>\n\n<user_message>\n"And now?"\n</user_message>',
          ).slice(1, -1),
        );
      }).pipe(Effect.scoped, Effect.provide(platform)),
    60_000,
  );
});
