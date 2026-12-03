import { describe, expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Deferred, Effect, Exit, Fiber, Latch, Layer, Scope, Stream } from 'effect';
import type { Duration } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import { TurnFailed } from '@wisp/agent/engine';
import type { EngineEvent, TurnInput } from '@wisp/agent/engine';
import { PRESENT_UI_TOOL } from '@wisp/agent/contract/reply-presentation';
import type { CapabilityView } from '@wisp/protocol/capabilities';
import { SnapshotGate } from '@wisp/wow-bridge/snapshots';
import { ChatGPTAuthError, ChatGPTRequestError } from '#/auth';
import { CapabilitySettings } from '#/capabilities';
import { initialSession, SessionState } from '#/session';
import type { AccountModel, Chat } from '#/session';
import { UsageTelemetry } from '#/telemetry';
import { make, ReplyPublisher } from '#/turns';
import type { TurnRunner } from '#/turns';
import { newChat, projectChats } from '#/chat';
import { queryCharacterSections } from '../../src/turns/context.ts';
import { serverLogging } from '#/platform/logger';
import {
  ModelProxyFailure,
  ModelConnectionError,
  ModelConnections,
  ModelRequestError,
} from '#/models';
import type { ModelProvider } from '#/models';
import { logged } from '../logged.ts';
import { current, currentChat, sessionState } from '../session-fixture.ts';
import { match } from '../support.ts';

type ChatTelemetry = Parameters<UsageTelemetry['Service']['chat']>[0];

const noUsage = { modelCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

/** What the engine streams for one turn: it ends when the turn completes and fails when it fails. */
type Delivery = Stream.Stream<EngineEvent, TurnFailed>;

const delivered = (events: readonly EngineEvent[]): Delivery => Stream.fromIterable(events);

/** A turn the engine failed with `error`, as `TurnFailed` carries it. */
const failedWith = (error: Error, reason?: 'rejected'): Delivery =>
  Stream.fail(
    new TurnFailed({ message: error.message, cause: error, ...(reason ? { reason } : {}) }),
  );

/** A delivery a test scripts as an async generator; what it throws fails the turn. */
const scripted = (events: () => AsyncGenerator<EngineEvent>): Delivery =>
  Stream.fromAsyncIterable(
    { [Symbol.asyncIterator]: events },
    (cause) => new TurnFailed({ message: String(cause), cause }),
  );

/** A turn whose model call failed with `cause`. */
const modelFailed = (cause: unknown): Delivery =>
  Stream.fail(new TurnFailed({ message: 'Private provider error', reason: 'other', cause }));

const providerError = (message: string, fields: { name?: string; code?: string } = {}) =>
  Object.assign(new Error(message), fields);

const text = (delta: string): EngineEvent => ({
  type: 'content.delta',
  data: { partId: 'reply', kind: 'text', delta },
});

/**
 * A delivery that never sends another event after `events`, until the turn
 * stops reading it. `reading` runs once it waits, and may interrupt;
 * `stopped` once the turn stopped it.
 */
const silentAfter = (
  events: readonly EngineEvent[],
  reading?: () => void,
  stopped?: () => void,
): Delivery =>
  Stream.concat(
    Stream.fromIterable(events),
    Stream.fromEffect(
      Effect.sync(() => reading?.()).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => stopped?.())),
      ),
    ),
  );

const model: AccountModel = { slug: 'model', displayName: 'Model', efforts: ['medium'] };

/** Lets fibers woken by settled Promises run. */
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));

interface FixtureOptions {
  readonly titlesEnabled?: boolean;
  readonly defaultModel?: string;
  readonly idleTimeout?: Duration.Input;
  readonly provider?: (model: string) => ModelProvider | undefined;
}

/**
 * A turn runner on one chat of the game session `one`, over an engine that
 * plays the deliveries `send` returns. The runner lives in its own scope:
 * `drain` closes it, which waits for the turns and titles still running.
 */
const fixture = Effect.fnUntraced(function* (options: FixtureOptions = {}) {
  const chat = newChat('chat', 'one');
  const send = vi.fn((_input: string): Delivery => delivered([text('Hello')]));
  const end = vi.fn((_session: string) => {});
  const newSessionId = vi.fn(() => 'eve');
  // The engine records each turn as JSON when it runs, so tests can look for what it carries.
  const engine = {
    newSessionId,
    end: (session: string) => Effect.sync(() => end(session)),
    send: (_session: string, input: TurnInput, _chatId: string) =>
      Stream.suspend(() => send(JSON.stringify(input))),
  };
  const models = vi.fn((): Effect.Effect<AccountModel[], ChatGPTAuthError | ChatGPTRequestError> =>
    Effect.succeed([model]),
  );
  const prepare = vi.fn(
    (_model: string): Effect.Effect<void, ModelConnectionError | ChatGPTAuthError> => Effect.void,
  );
  const complete = vi.fn(
    (
      _model: string,
      _instructions: string,
      _text: string,
    ): Effect.Effect<string, ModelRequestError> => Effect.succeed('Generated title'),
  );
  const hasProvider = vi.fn(() => true);
  const accountBusy = vi.fn(() => false);
  const flushSnapshot = vi.fn<() => void>();
  const changed = vi.fn<() => void>();
  const observeTool = vi.fn<(event: unknown) => void>();
  const chats: ChatTelemetry[] = [];
  // Each commit is a change the publisher and chat persistence hear about.
  const session = sessionState(
    { ...initialSession([chat]), activeTransport: 'one', activeChat: 'chat' },
    () => void changed(),
  );
  const ready = yield* Latch.make(true);
  const stopping = yield* Latch.make();
  const services = Layer.mergeAll(
    // Random bytes of zeros, so a message without an id gets a known one.
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size)),
    ),
    Layer.succeed(SessionState, session),
    Layer.mock(ModelConnections, {
      models: Effect.suspend(() => models()),
      prepare: (name) => prepare(name),
      complete: (name, instructions, input) => complete(name, instructions, input),
      hasProvider: Effect.sync(() => hasProvider()),
      provider: (name) => Effect.sync(() => options.provider?.(name)),
    }),
    Layer.mock(CapabilitySettings, {
      agentFile: 'agent-capabilities.json',
      publish: Effect.void,
      enabled: () => Effect.succeed(options.titlesEnabled ?? true),
      snapshot: Effect.succeed<CapabilityView[]>([]),
    }),
    Layer.mock(UsageTelemetry, {
      chat: (turn) => Effect.sync(() => void chats.push(turn)),
      toolObserver: () =>
        Effect.succeed({ observe: (event: unknown) => Effect.sync(() => observeTool(event)) }),
      usageObserver: Effect.succeed({ observe: () => Effect.void, usage: Effect.succeed(noUsage) }),
    }),
    // Building the snapshot reads the database before it projects the chats.
    Layer.succeed(
      ReplyPublisher,
      ReplyPublisher.of({
        publishNow: Effect.promise(() => Promise.resolve()).pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.andThen(Effect.sync(() => flushSnapshot())),
        ),
      }),
    ),
  );
  const scope = yield* Scope.make();
  const turns = yield* make({
    engine,
    ready,
    stopping,
    defaultModel: Effect.succeed(options.defaultModel ?? 'model'),
    accountBusy: Effect.sync(() => accountBusy()),
    isCustomMcpConnection: () => Effect.succeed(false),
    ...(options.idleTimeout ? { idleTimeout: options.idleTimeout } : {}),
  }).pipe(Scope.provide(scope), Effect.provide(services));
  // For the engine's callbacks, which run outside the test's Effect.
  const testContext = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(testContext);
  // The chat as a turn last left it, for a chat the session dropped.
  let left: Chat = chat;
  return {
    /** The chat as the session holds it, or as its turn left it once deleted. */
    get chat(): Chat {
      left = currentChat(session, chat.id) ?? left;
      return left;
    },
    /** Stores what `f` makes of the chat, as another part of Wisp would. */
    edit: (f: (chat: Chat) => Chat) => session.stageChat(chat.id, f),
    session,
    turns,
    runPromise,
    runFork: Effect.runForkWith(testContext),
    runSync: Effect.runSyncWith(testContext),
    run: (input: string, messageId?: string, context?: unknown) =>
      turns.run({ chat, text: input, messageId, context }).pipe(
        Effect.flatMap((chat) =>
          Effect.sync(() => {
            left = chat;
          }),
        ),
      ),
    /** Runs `present` from outside the turn, as the agent server does. */
    present: (callId: string, input: Parameters<TurnRunner['Service']['present']>[2]) =>
      runPromise(turns.present(chat, callId, input)),
    drain: Scope.close(scope, Exit.void),
    send,
    end,
    newSessionId,
    models,
    prepare,
    complete,
    hasProvider,
    accountBusy,
    ready,
    stopping,
    flushSnapshot,
    changed,
    observeTool,
    chats,
    lastChat: () => chats.at(-1),
    changeCharacter: session.update((state) => ({ ...state, activeTransport: 'two' })),
    deleteChat: session.update((state) => ({ ...state, chats: [] })),
  };
});

const panel = {
  nodes: [{ id: 'level', kind: 'stat' as const, label: 'Level', value: '10' }],
  references: {},
};

describe('TurnRunner', () => {
  it.effect('a complete turn projects streamed content and settles once', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.run('Question');
      expect(f.chat.status).toBe('done');
      expect(
        f.chat.messages
          .filter((m) => m.role === 'assistant')
          .map((m) => m.text)
          .join(''),
      ).toBe('Hello');
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.flushSnapshot).toHaveBeenCalledTimes(1);
      const [timing] = yield* logged('chat.turn_timing');
      expect(timing?.firstTextMs).toBeGreaterThanOrEqual(0);
      yield* f.drain;
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a message sent without an id gets a random one', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ titlesEnabled: false });
      yield* f.run('Question');
      expect(f.chat.messages.find((message) => message.role === 'user')?.id).toBe(
        '00000000-0000-4000-8000-000000000000',
      );
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a second turn on a working chat does nothing', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ titlesEnabled: false });
      const reading = yield* Deferred.make<void>();
      f.send.mockReturnValueOnce(silentAfter([], () => Deferred.doneUnsafe(reading, Exit.void)));
      const first = yield* Effect.forkChild(f.run('First'));
      yield* Deferred.await(reading);
      yield* f.run('Second');
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.chat.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual([
        'First',
      ]);
      yield* f.turns.interrupt(f.chat);
      yield* Fiber.join(first);
      expect(f.chat.status).toBe('interrupted');
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a chat starts on the first available model when no default is known yet', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ titlesEnabled: false, defaultModel: '' });
      yield* f.run('Question');
      expect(f.chat.status).toBe('done');
      expect(f.prepare).toHaveBeenCalledWith('model');
      expect(f.chat.modelSettings).toEqual({ model: 'model', effort: 'medium' });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a streamed comparison requests publication before the tool settles', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const state = () => ({ ...current(f.session), activeChat: f.chat.id });
      const previews: string[] = [];
      f.flushSnapshot.mockImplementation(() => {
        const row = projectChats(state()).chats[0]?.messages?.at(-1);
        if (row?.role === 'tool') {
          previews.push(row.text);
        }
      });
      let previewsBeforeSettlement: string[] = [];
      f.send.mockReturnValueOnce(
        scripted(async function* () {
          yield text('I will compare the setups.');
          yield {
            type: 'call.input',
            data: {
              callId: 'comparison',
              name: PRESENT_UI_TOOL,
              delta: '{"nodes":[{"kind":"comparison"',
            },
          };
          previewsBeforeSettlement = [...previews];
          yield { type: 'call.settled', data: { callId: 'comparison', outcome: 'failed' } };
        }),
      );
      yield* f.run('Compare my setups');
      expect(f.chat.status).toBe('done');
      expect(previewsBeforeSettlement).toEqual(['Creating comparison']);
      expect(projectChats(state()).chats[0]?.messages?.some((m) => m.role === 'tool')).toBe(false);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('real streamed turns report their mode, outcome and tool lifecycle to telemetry', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.edit((chat) => ({ ...chat, inline: true }));
      yield* f.run('Private question');
      expect(f.observeTool).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'content.delta' }),
      );
      const [timing] = yield* logged('chat.turn_timing');
      expect(timing?.firstTextMs).toBeGreaterThanOrEqual(0);
      expect(f.lastChat()).toEqual({
        mode: 'hover',
        outcome: 'completed',
        duration: match.any(Number),
        errorCode: undefined,
        firstTextMs: timing?.firstTextMs,
        usage: noUsage,
      });
      yield* f.edit((chat) => ({ ...chat, inline: false, routineId: 'private-routine-id' }));
      yield* f.run('Private routine');
      expect(f.lastChat()).toMatchObject({
        mode: 'routine',
        outcome: 'completed',
        firstTextMs: match.any(Number),
        usage: noUsage,
      });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('chat telemetry distinguishes early failures before a turn reaches the engine', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.accountBusy.mockReturnValueOnce(true);
      f.prepare.mockReturnValueOnce(
        Effect.fail(new ChatGPTAuthError({ message: 'Private account details' })),
      );
      f.prepare.mockReturnValueOnce(
        Effect.fail(new ModelConnectionError({ message: 'Private model details' })),
      );
      f.models.mockReturnValueOnce(
        Effect.fail(new ChatGPTRequestError({ cause: new Error('Private model catalog details') })),
      );
      yield* f.ready.close;
      for (const code of [
        'engine_not_ready',
        'account_busy',
        'model_auth_failed',
        'model_preparation_failed',
        'model_catalog_failed',
      ]) {
        yield* f.run('Private question');
        yield* f.ready.open;
        expect(f.lastChat()).toEqual({
          mode: 'chat',
          outcome: 'failed',
          duration: match.any(Number),
          errorCode: code,
          firstTextMs: undefined,
          usage: noUsage,
        });
      }
      expect(f.chat.messages.at(-1)?.text).toBe('Private model catalog details');
      expect(f.send).not.toHaveBeenCalled();
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('chat telemetry distinguishes failed, timed-out and interrupted turns', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      // A stream that dies before its first event, which the engine itself never does.
      f.send.mockReturnValueOnce(Stream.die(Error('Private provider error')));
      yield* f.run('Private question');
      expect(f.lastChat()).toMatchObject({ outcome: 'failed', errorCode: 'turn_start_failed' });

      f.send.mockReturnValueOnce(
        failedWith(providerError('Private provider error', { code: 'private-provider-code' })),
      );
      yield* f.run('Private question');
      expect(f.lastChat()).toMatchObject({ outcome: 'failed', errorCode: 'turn_result_failed' });

      f.send.mockReturnValueOnce(
        failedWith(providerError('Private provider error', { name: 'TimeoutError' })),
      );
      yield* f.run('Private question');
      expect(f.chat.status).toBe('error');
      expect(f.lastChat()).toMatchObject({ outcome: 'timeout', errorCode: 'timeout' });

      // Interrupted while the delivery fails: an interruption, not a failure.
      f.send.mockImplementationOnce(() =>
        Stream.unwrap(
          Effect.forkDetach(f.turns.interrupt(f.chat)).pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.as(failedWith(new DOMException('Private provider error', 'TimeoutError'))),
          ),
        ),
      );
      yield* f.run('Private question');
      expect(f.chat.status).toBe('interrupted');
      expect(f.lastChat()).toMatchObject({ outcome: 'cancelled', errorCode: undefined });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('chat telemetry separates plan usage limits from other failures', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.send.mockReturnValueOnce(
        failedWith(
          providerError('Private plan details', {
            code: 'subscription_sharing_usage_limit_exceeded',
          }),
        ),
      );
      yield* f.run('Private question');
      expect(f.chat.status).toBe('error');
      expect(f.lastChat()).toMatchObject({ outcome: 'failed', errorCode: 'usage_limit' });
      // Routines read this classification; the message alone does not mention a limit.
      expect(yield* f.turns.endedOnUsageLimit(f.chat)).toBe(true);

      f.send.mockReturnValueOnce(
        failedWith(Error('You exceeded your current quota, please check your plan.')),
      );
      yield* f.run('Private question');
      expect(f.lastChat()).toMatchObject({ outcome: 'failed', errorCode: 'usage_limit' });

      yield* f.run('Private question');
      expect(yield* f.turns.endedOnUsageLimit(f.chat)).toBe(false);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('plain source schedules persistence before a reply can be rendered', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.send.mockReturnValueOnce(
        scripted(async function* () {
          const before = f.changed.mock.calls.length;
          yield text('Primera parte');
          expect(f.chat.messages.find((message) => message.id === 'text-reply')?.text).toBe(
            'Primera parte',
          );
          expect(f.changed.mock.calls.length).toBeGreaterThan(before);
          yield {
            type: 'content.completed',
            data: { partId: 'reply', kind: 'text', value: 'Primera parte completa' },
          };
        }),
      );
      yield* f.run('Question');
      expect(f.chat.messages.find((message) => message.id === 'text-reply')?.text).toBe(
        'Primera parte completa',
      );
      expect(f.send).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(serverLogging)),
  );

  for (const { interval, expectedPreviews } of [
    { interval: 10, expectedPreviews: 2 },
    { interval: 100, expectedPreviews: 17 },
  ]) {
    it.effect(
      `source persistence retains preview coalescing throughout a reply (${interval} ms)`,
      () =>
        Effect.gen(function* () {
          // The reply coalesces the previews it flushes on the clock's time.
          // Titles would publish mid-stream; this test measures reply previews only.
          const f = yield* fixture({ titlesEnabled: false });
          const state = () => ({ ...current(f.session), activeChat: f.chat.id });
          const gate = new SnapshotGate();
          let publications = 0,
            previews = 0,
            completions = 0;
          f.changed.mockImplementation(() => {
            const snapshot = gate.next(projectChats(state()));
            if (snapshot) {
              publications++;
              expect(JSON.stringify(snapshot)).not.toContain('rawReply');
            }
          });
          f.send.mockReturnValueOnce(
            scripted(async function* () {
              const baseline = publications;
              for (let index = 0; index < 100; index++) {
                await f.runPromise(TestClock.setTime((index + 1) * interval));
                const changes = f.changed.mock.calls.length;
                yield text('a');
                expect(f.changed.mock.calls.length).toBeGreaterThan(changes);
              }
              expect(f.chat.messages.find((message) => message.id === 'text-reply')?.text).toBe(
                'a'.repeat(100),
              );
              previews = publications - baseline;
              yield {
                type: 'content.completed',
                data: { partId: 'reply', kind: 'text', value: 'a'.repeat(100) },
              };
              completions = publications - baseline;
              expect(projectChats(state()).chats[0]?.messages?.at(-1)?.text).toBe('a'.repeat(100));
            }),
          );
          yield* f.run('Question');
          expect(previews).toBe(expectedPreviews);
          expect(completions).toBe(expectedPreviews + 1);
          expect(f.chat.status).toBe('done');
        }).pipe(Effect.provide(serverLogging)),
    );
  }

  it.effect('the active runner accepts presentation RPCs and rejects them after the turn', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.send.mockReturnValueOnce(
        scripted(async function* () {
          // The local RPC may arrive before its requested event reaches the server.
          const accepted = f.present('ui', panel);
          yield { type: 'turn.started', data: { turnId: 'turn' } };
          yield {
            type: 'call.requested',
            data: { callId: 'ui', capability: { name: PRESENT_UI_TOOL, kind: 'tool' } },
          };
          const output = await accepted;
          expect(f.chat.messages.at(-1)?.ui).toEqual([]);
          yield { type: 'call.settled', data: { callId: 'ui', outcome: 'completed', output } };
        }),
      );
      yield* f.run('Question');
      expect(f.chat.messages.at(-1)?.ui).toEqual(panel.nodes);
      expect(f.chat.activity).toEqual([]);
      const late = yield* Effect.flip(f.turns.present(f.chat, 'late', panel));
      expect(late.message).toContain('no longer active');
    }).pipe(Effect.provide(serverLogging)),
  );

  for (const change of ['character', 'delete', 'interrupt'] as const) {
    it.effect(`a ${change} change rejects a presentation awaiting its requested event`, () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        let rejected: Promise<void> | undefined;
        f.send.mockReturnValueOnce(
          scripted(async function* () {
            rejected = expect(f.present('ui', panel)).rejects.toThrow();
            if (change === 'character') {
              f.runSync(f.changeCharacter);
            } else if (change === 'delete') {
              f.runSync(f.deleteChat);
            } else {
              f.runFork(f.turns.interrupt(f.chat));
            }
            yield {
              type: 'call.requested',
              data: { callId: 'ui', capability: { name: PRESENT_UI_TOOL, kind: 'tool' } },
            };
          }),
        );
        yield* f.run('Question');
        yield* Effect.promise(() => rejected ?? Promise.resolve());
        expect(f.chat.messages.some((message) => message.ui?.length)).toBe(false);
        expect(f.chat.status).toBe('interrupted');
      }).pipe(Effect.provide(serverLogging)),
    );
  }

  it.effect('a presentation for an interrupted turn reports the interruption', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      let failure: unknown;
      f.send.mockReturnValueOnce(
        scripted(async function* () {
          const accepted = f.present('ui', panel).catch((error: unknown) => {
            failure = error;
          });
          f.runFork(f.turns.interrupt(f.chat));
          yield { type: 'turn.started', data: { turnId: 'turn' } };
          await accepted;
        }),
      );
      yield* f.run('Question');
      yield* settle;
      expect(failure).toMatchObject({ message: 'The reply was stopped.' });
      expect(f.chat.status).toBe('interrupted');
      expect(f.chat.messages.at(-1)).toEqual({
        role: 'system',
        text: 'This operation was aborted',
      });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('old assistant messages cannot count as the first text of a new turn', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.edit((chat) => ({
        ...chat,
        messages: [...chat.messages, { role: 'assistant', text: 'Previous answer' }],
      }));
      f.send.mockReturnValueOnce(
        delivered([
          {
            type: 'call.requested',
            data: {
              callId: 'call',
              capability: { name: 'wow__query_character', kind: 'tool', label: 'Reading quests' },
            },
          },
          { type: 'call.settled', data: { callId: 'call', outcome: 'completed' } },
        ]),
      );
      yield* f.run('Next question');
      const [timing] = yield* logged('chat.turn_timing');
      expect(timing).toBeDefined();
      expect(timing?.firstTextMs).toBeUndefined();
      expect(f.lastChat()).toMatchObject({ outcome: 'completed', firstTextMs: undefined });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect(
    'a turn keeps its quest reading available to tools without inserting it into model input',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        const context = {
          capturedAt: 123,
          sections: {
            character: { status: 'available', data: { name: 'Mage', realm: 'Realm' } },
            quests: {
              status: 'available',
              data: {
                quests: [{ id: 1492, title: 'Private delivery', objectives: [], complete: true }],
                count: 1,
                truncated: false,
              },
            },
          },
        };
        const live = vi.fn(() => Effect.succeed({ sections: {} }));
        // A tool of the turn reads the quests while the turn runs.
        let sections: unknown;
        f.send.mockReturnValueOnce(
          scripted(async function* () {
            sections = await f.runPromise(queryCharacterSections(f.chat, ['quests'], live));
            yield text('Hello');
          }),
        );
        yield* f.run('What next?', 'message', context);
        expect(f.send.mock.calls[0]?.[0]).not.toContain('Private delivery');
        expect(JSON.stringify(sections)).toContain('Private delivery');
        expect(live).not.toHaveBeenCalled();
        // The reading goes with the turn it was sent with.
        yield* queryCharacterSections(f.chat, ['quests'], live);
        expect(live).toHaveBeenCalledTimes(1);
        yield* f.run('Another question', 'message2', undefined);
        yield* queryCharacterSections(f.chat, ['quests'], live);
        expect(live).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(serverLogging)),
  );

  for (const change of ['character', 'delete'] as const) {
    it.effect(
      `a ${change} change while resolving model settings cannot start an obsolete turn`,
      () =>
        Effect.gen(function* () {
          const f = yield* fixture();
          const asked = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          f.models.mockReturnValueOnce(
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as([model]),
            ),
          );
          const turn = yield* Effect.forkChild(f.run('Question'));
          yield* Deferred.await(asked);
          yield* change === 'character' ? f.changeCharacter : f.deleteChat;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(turn);
          expect(f.send).not.toHaveBeenCalled();
          expect(f.chat.status).toBe('interrupted');
        }).pipe(Effect.provide(serverLogging)),
    );
  }

  it.effect('interrupting a delivery interrupts its stream and drains the runner', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const reading = yield* Deferred.make<void>();
      let aborted = false;
      f.send.mockReturnValueOnce(
        silentAfter(
          [],
          () => Deferred.doneUnsafe(reading, Exit.void),
          () => (aborted = true),
        ),
      );
      const turn = yield* Effect.forkChild(f.run('Question'));
      yield* Deferred.await(reading);
      yield* f.turns.interrupt(f.chat);
      yield* Fiber.join(turn);
      yield* f.drain;
      expect(aborted).toBe(true);
      expect(f.chat.status).toBe('interrupted');
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a turn stopped while the engine runs it settles once its stream stops', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ titlesEnabled: false });
      // The engine's turn runs in the turn's own fiber: it starts reading here
      // and stops the turn from inside, before anything else reads it.
      f.send.mockReturnValueOnce(
        Stream.concat(
          Stream.make(text('Hal')),
          Stream.fromEffect(
            Effect.forkDetach(f.turns.interrupt(f.chat)).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      );
      yield* f.run('Question');
      expect(f.chat.status).toBe('interrupted');
      expect(f.chat.messages.at(-1)).toEqual({
        role: 'system',
        text: 'This operation was aborted',
      });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a turn the engine stops on its own settles as interrupted', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ titlesEnabled: false });
      f.send.mockReturnValueOnce(
        Stream.concat(Stream.make(text('Hal')), Stream.fromEffect(Effect.interrupt)),
      );
      yield* f.run('Question');
      expect(f.chat.status).toBe('interrupted');
      expect(f.lastChat()).toMatchObject({ outcome: 'cancelled', errorCode: undefined });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a cancelled turn settles as cancelled and keeps its message', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ titlesEnabled: false });
      const reading = yield* Deferred.make<void>();
      f.send.mockReturnValueOnce(
        silentAfter([text('Hal')], () => Deferred.doneUnsafe(reading, Exit.void)),
      );
      const turn = yield* Effect.forkChild(f.run('Question'));
      yield* Deferred.await(reading);
      yield* f.turns.cancel(f.chat);
      yield* Fiber.join(turn);
      expect(f.chat.status).toBe('cancelled');
      expect(f.chat.messages.some((m) => m.role === 'system')).toBe(false);
      expect(f.lastChat()).toMatchObject({ outcome: 'cancelled', errorCode: undefined });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('no turn starts once Wisp is stopping', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      expect(yield* f.turns.accepting).toBe(true);
      yield* f.stopping.open;
      expect(yield* f.turns.accepting).toBe(false);
      yield* f.run('Question');
      expect(f.chat.status).toBe('idle');
      expect(f.chat.messages).toEqual([]);
      expect(f.chats).toEqual([]);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('closing the runner interrupts its turns and waits for their titles', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const title = yield* Deferred.make<string>();
      const reading = yield* Deferred.make<void>();
      f.complete.mockReturnValueOnce(Deferred.await(title));
      f.send.mockReturnValueOnce(silentAfter([], () => Deferred.doneUnsafe(reading, Exit.void)));
      const turn = yield* Effect.forkChild(f.run('Ruta por Durotar'));
      yield* Deferred.await(reading);
      const drained = yield* Effect.forkChild(f.drain);
      yield* Fiber.join(turn);
      expect(f.chat.status).toBe('interrupted');
      // The title is still being generated, so closing waits for it.
      yield* settle;
      expect(drained.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(title, 'Ruta por Durotar');
      yield* Fiber.join(drained);
      expect(f.chat.title).toBe('Ruta por Durotar');
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a failed turn keeps its session, so a retry continues it', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.run('Earlier question', 'earlier');
      f.send.mockReturnValueOnce(failedWith(new Error('Provider unavailable')));
      yield* f.run('Explain that quest', 'failed');
      expect(f.chat.status).toBe('error');
      expect(f.chat.agentSession).toBe('eve');
      expect(f.end).not.toHaveBeenCalled();
      yield* f.run('Explain that quest', 'failed');
      expect(f.chat.status).toBe('done');
      expect(f.chat.messages.filter((m) => m.id === 'failed')).toHaveLength(1);
      // The same session continues; the engine logs the visible history only for a session without a log.
      expect(f.send.mock.calls.at(-1)?.[0]).toContain('"text":"Explain that quest"');
      expect(f.newSessionId).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a request the provider rejected starts a new session from the visible chat', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.run('Earlier question', 'earlier');
      f.send.mockReturnValueOnce(
        failedWith(
          Object.assign(new Error('Invalid request'), { name: 'AI_APICallError' }),
          'rejected',
        ),
      );
      yield* f.run('Explain that quest', 'failed');
      expect(f.end).toHaveBeenCalledWith('eve');
      expect(f.chat.agentSession).toBeUndefined();
      yield* f.run('Try that again', 'follow-up');
      const input = f.send.mock.calls.at(-1)?.[0];
      expect(input).toContain('Earlier question');
      expect(input).toContain('Explain that quest');
      expect(f.newSessionId).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('names a new conversation beside the reply without delaying it', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const title = yield* Deferred.make<string>();
      f.complete.mockReturnValueOnce(Deferred.await(title));
      yield* f.run('  Ruta\n por Durotar  ');
      // The reply finished while the title was still pending.
      expect(f.chat.status).toBe('done');
      expect(f.chat.title).toBe('New conversation');
      expect(f.send.mock.calls[0]?.[0]).not.toContain('needsTitle');
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect(f.complete.mock.calls[0]?.[0]).toBe('model');
      expect(f.complete.mock.calls[0]?.[2]).toContain('Ruta\n por Durotar');
      yield* Deferred.succeed(title, '"Ruta por Durotar."\nExtra line');
      yield* settle;
      expect(f.chat.title).toBe('Ruta por Durotar');
      expect(f.chat.titleGenerated).toBe(true);
      yield* f.run('Otra pregunta');
      expect(f.complete).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a generated title never replaces a name chosen meanwhile', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const title = yield* Deferred.make<string>();
      f.complete.mockReturnValueOnce(Deferred.await(title));
      yield* f.run('Ruta por Durotar');
      yield* f.edit((chat) => ({ ...chat, title: 'Mi ruta', titleGenerated: true }));
      yield* Deferred.succeed(title, 'Ruta por Durotar');
      yield* f.drain;
      expect(f.chat.title).toBe('Mi ruta');
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a title that takes too long is given up after 20 seconds', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.complete.mockReturnValueOnce(Effect.never);
      yield* f.run('Hola');
      yield* TestClock.adjust('19999 millis');
      expect(yield* logged('chat.title_failed')).toEqual([]);
      yield* TestClock.adjust('1 millis');
      expect(yield* logged('chat.title_failed')).toMatchObject([
        { error: 'The chat title was not ready within 20 seconds.' },
      ]);
      expect(f.chat.titleGenerated).not.toBe(true);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a failed title keeps the reply and is retried on a later turn', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.complete.mockReturnValueOnce(
        Effect.fail(new ModelRequestError({ cause: Error('Private provider error') })),
      );
      yield* f.run('Hola');
      expect(f.chat.status).toBe('done');
      expect(f.chat.titleGenerated).not.toBe(true);
      expect(yield* logged('chat.title_failed')).toMatchObject([
        { error: 'Private provider error' },
      ]);
      yield* f.run('Quiero una build de mago');
      yield* f.drain;
      expect(f.complete).toHaveBeenCalledTimes(2);
      expect(f.chat.title).toBe('Generated title');
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('does not automatically name inline or proactive conversations', () =>
    Effect.gen(function* () {
      for (const kind of ['inline', 'proactive'] as const) {
        const f = yield* fixture();
        yield* f.edit((chat) => ({ ...chat, [kind]: true }));
        yield* f.run('A different title');
        yield* f.drain;
        expect(f.chat.title).toBe('New conversation');
        expect(f.complete).not.toHaveBeenCalled();
      }
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('disabled titles do not request automatic naming', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ titlesEnabled: false });
      yield* f.run('Help me choose talents');
      yield* f.drain;
      expect(f.chat.titleGenerated).not.toBe(true);
      expect(f.complete).not.toHaveBeenCalled();
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a turn with no AI provider stops before the engine and explains the fix', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.hasProvider.mockReturnValueOnce(false);
      yield* f.run('Private question');
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(f.chat.status).toBe('error');
      expect(f.chat.messages.at(-1)).toEqual({
        role: 'system',
        text: match.stringContaining('connect ChatGPT or an API key'),
        notice: 'noProvider',
      });
      expect(f.lastChat()).toMatchObject({ outcome: 'failed', errorCode: 'no_provider' });

      // Other failures keep their own message and carry no notice code.
      f.prepare.mockReturnValueOnce(
        Effect.fail(new ModelConnectionError({ message: 'Model is no longer configured.' })),
      );
      yield* f.run('Private question');
      expect(f.chat.messages.at(-1)).toEqual({
        role: 'system',
        text: 'Model is no longer configured.',
      });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a turn whose engine goes silent fails as a timeout and frees the engine session', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ idleTimeout: '30 millis' });
      const reading = yield* Deferred.make<void>();
      f.send.mockReturnValueOnce(
        silentAfter([text('Hel')], () => Deferred.doneUnsafe(reading, Exit.void)),
      );
      const turn = yield* Effect.forkChild(f.run('Question'));
      yield* Deferred.await(reading);
      yield* TestClock.adjust('29 millis');
      expect(f.chat.status).toBe('working');
      yield* TestClock.adjust('1 millis');
      yield* Fiber.join(turn);
      expect(f.chat.status).toBe('error');
      expect(f.chat.messages.at(-1)?.text).toMatch(/received nothing from the AI for 1 minutes/);
      // A stall is not the history's fault; the next turn continues the session.
      expect(f.end).not.toHaveBeenCalled();
      expect(f.chat.agentSession).toBe('eve');
      expect(f.lastChat()).toMatchObject({ outcome: 'timeout', errorCode: 'timeout' });
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('steady engine activity keeps a long turn alive past the idle timeout', () =>
    Effect.gen(function* () {
      const f = yield* fixture({ idleTimeout: '40 millis' });
      const gaps = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>());
      const waiting = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>());
      f.send.mockReturnValueOnce(
        scripted(async function* () {
          for (const [index, gap] of gaps.entries()) {
            const next = waiting[index];
            if (next) Deferred.doneUnsafe(next, Exit.void);
            await f.runPromise(Deferred.await(gap));
            yield text('a');
          }
        }),
      );
      const turn = yield* Effect.forkChild(f.run('Question'));
      for (const [index, gap] of gaps.entries()) {
        const next = waiting[index];
        if (next) yield* Deferred.await(next);
        // 100 ms in all, more than twice the idle timeout, 20 ms between events.
        yield* TestClock.adjust('20 millis');
        yield* Deferred.succeed(gap, undefined);
      }
      yield* Fiber.join(turn);
      expect(f.chat.status).toBe('done');
      expect(f.end).not.toHaveBeenCalled();
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect(
    'chat telemetry names the provider and why the model request behind a failed turn failed',
    () =>
      Effect.gen(function* () {
        const connection = '00000000-0000-4000-8000-000000000001';
        const connectionModel = 'connection:' + connection + ':private-model';
        const f = yield* fixture({
          defaultModel: connectionModel,
          provider: (slug) => (slug === connectionModel ? 'google' : 'chatgpt'),
        });
        f.models.mockReturnValue(
          Effect.succeed([{ slug: connectionModel, displayName: 'Private', efforts: ['medium'] }]),
        );
        const failureKind = Effect.fnUntraced(function* (delivery: Delivery) {
          f.send.mockReturnValueOnce(delivery);
          yield* f.run('Private question');
          return f.lastChat()?.failureKind;
        });

        // A turn that failed for another reason names none.
        expect(
          yield* failureKind(failedWith(providerError('Private provider error', { code: 'x' }))),
        ).toBeUndefined();
        expect(f.lastChat()).toMatchObject({
          outcome: 'failed',
          errorCode: 'turn_result_failed',
          provider: 'google',
        });
        // The proxy's refusal says why it refused, behind whatever wrapped it.
        expect(
          yield* failureKind(
            modelFailed(
              new Error('Wrapped', {
                cause: new ModelProxyFailure({ message: 'Private', kind: 'wisp_rejected' }),
              }),
            ),
          ),
        ).toBe('wisp_rejected');
        // A provider's answer says it with its status.
        expect(
          yield* failureKind(
            modelFailed(Object.assign(new Error('Not Found'), { statusCode: 404 })),
          ),
        ).toBe('not_found');
        // A model call that broke on its deadline or the network.
        expect(yield* failureKind(modelFailed(new DOMException('Private', 'TimeoutError')))).toBe(
          'timeout',
        );
        expect(yield* failureKind(modelFailed(new TypeError('terminated')))).toBe('network');
        expect(yield* failureKind(modelFailed(new Error('Private')))).toBeUndefined();
        // A completed turn names none.
        expect(yield* failureKind(delivered([]))).toBeUndefined();
        expect(f.lastChat()).toMatchObject({ outcome: 'completed', provider: 'google' });
      }).pipe(Effect.provide(serverLogging)),
  );
});
