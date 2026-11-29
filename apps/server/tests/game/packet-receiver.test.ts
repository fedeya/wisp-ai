import { expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import { Deferred, Effect, Fiber, FileSystem, Latch, Layer, Path, Schema, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import type { EngineEvent, EngineResult, TurnInput } from '@wisp/agent/engine';
import type { GameCall } from '@wisp/wow-bridge';
import { testLogs } from '../capture-logs.ts';
import { createPacketReceiver } from '../../src/game/packet-receiver.ts';
import { serverLogging } from '#/platform/logger';
import { makeModelFailures, ModelConnections } from '#/models';
import { newChat } from '#/chat';
import type { AccountModel, Chat, Session } from '#/session';
import { CapabilitySettings, IntegrationState, UnknownCapability } from '#/capabilities';
import { initialSession, make as makeSession, SessionState } from '#/session';
import { UsageTelemetry } from '#/telemetry';
import * as Turns from '#/turns';
import type { TurnRequest } from '#/turns';
import { unsavedCapabilitiesLayer } from '../capabilities/fixture.ts';
import { RoutineRepository } from '#/routines';
import { PanelRepository } from '#/panels';
import { gameEvent } from '../game-event-fixture.ts';

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const unused = () => Effect.die(new Error('The packet receiver test does not expect this call'));

/** A routine repository with the operations a test gives; the others die if called. */
const routinesWith = (operations: Partial<RoutineRepository['Service']>) =>
  RoutineRepository.of({
    list: unused,
    history: unused,
    getRun: unused,
    mutate: unused,
    observe: unused,
    claim: unused,
    finish: unused,
    skip: unused,
    defer: unused,
    changes: Stream.empty,
    ...operations,
  });

/** What the receiver runs on besides its dependencies: the disk, Node's random and the logs. */
const environment = Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
  NodeCrypto.layerSecureRandom,
  unsavedCapabilitiesLayer(),
  serverLogging,
);

/** The session most tests start from: window `one`, with a working chat `old`. */
const oldWorkingChat = (): Session => ({
  ...initialSession([{ ...newChat('old', 'one'), agentSession: 'eve', status: 'working' }]),
  activeTransport: 'one',
  currentCharacterKey: 'old-character',
  inlineChat: 'old-inline',
  panelCommand: { seq: 1, id: 'panel', characterKey: 'old-character', action: 'show' },
});

/** Window `one` asks to change chat `old`'s model, in its request `change-<seq>`. */
const modelChange = (seq: number, model: string) =>
  gameEvent({
    type: 'chat_model_set',
    requestId: 'change-' + seq,
    session: 'one',
    seq,
    at: seq,
    chat: 'old',
    data: { model },
  });

/** Window `one` reports how chat `old`'s quick question shows. */
const inlineStatus = (seq: number, data: Record<string, unknown>) =>
  gameEvent({ type: 'inline_status', session: 'one', seq, at: seq, chat: 'old', data });

/** Window `one` switches capability `key`, in its request `switch-<seq>`. */
const capabilitySwitch = (seq: number, key: string, enabled: boolean) =>
  gameEvent({
    type: 'capability_set',
    session: 'one',
    seq,
    at: seq,
    key,
    enabled,
    requestId: 'switch-' + seq,
  });

/** Window `one`'s memory page asks for something, in its request `memory-<seq>`. */
const memoryRequest = (seq: number, fields: Record<string, unknown>) =>
  gameEvent({ session: 'one', seq, at: seq, requestId: 'memory-' + seq, ...fields });

const fixture = Effect.fnUntraced(function* (
  overrides: Partial<Parameters<typeof createPacketReceiver>[0]> = {},
  initial: Session | SessionState['Service'] = oldWorkingChat(),
) {
  const session = 'get' in initial ? initial : yield* makeSession(initial);
  const end = vi.fn(async (_session: string) => {});
  // The turns the packets start, run, interrupt and cancel.
  const start = vi.fn((_turn: TurnRequest) => Effect.void);
  const run = vi.fn((turn: TurnRequest) => Effect.succeed(turn.chat));
  const interrupt = vi.fn((_chat: Pick<Chat, 'id'>) => Effect.void);
  const cancel = vi.fn((_chat: Pick<Chat, 'id'>) => Effect.void);
  const models = vi.fn((): AccountModel[] => []);
  const receive = yield* createPacketReceiver({
    request: () => Effect.void,
    capabilitySettings: yield* CapabilitySettings,
    integrationState: yield* IntegrationState,
    engine: { end },
    models: { models: Effect.sync(() => models()) },
    routineRepository: routinesWith({}),
    panelRepository: PanelRepository.of({
      all: unused(),
      list: unused,
      mutate: unused,
      refresh: unused(),
      changes: Stream.empty,
    }),
    memoryRepository: { read: () => Effect.succeed([]), update: () => Effect.succeed([]) },
    catalog: { refresh: Effect.void },
    setCapability: () => Effect.void,
    turns: { start, run, interrupt, cancel },
    runtime: 'unused',
    snapshot: { invalidate: Effect.void },
    ...overrides,
  }).pipe(Effect.provideService(SessionState, session));
  /** The chat `id` as the session holds it now. */
  const chat = (id: string) =>
    Effect.map(session.get, (state) => state.chats.find((chat) => chat.id === id));
  /** Stores what `f` makes of the chat `id`, as another part of Wisp would. */
  const edit = (id: string, f: (chat: Chat) => Chat) => session.stageChat(id, f);
  return { state: session.get, chat, receive, edit, cancel, end, interrupt, start, run, models };
});

it.effect('Stop during first-turn model preparation prevents engine dispatch', () =>
  Effect.gen(function* () {
    const chat = newChat('chat', 'one');
    const session = yield* makeSession({
      ...initialSession([chat]),
      activeTransport: 'one',
      activeChat: chat.id,
    });
    const preparing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const prepare = vi.fn((_model: string) =>
      Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(release))),
    );
    const send = vi.fn((_session: string, _input: TurnInput, _signal: AbortSignal) => ({
      events: (async function* (): AsyncGenerator<EngineEvent> {})(),
      result: Promise.resolve<EngineResult>({ status: 'completed' }),
    }));
    const newSessionId = vi.fn(() => 'session');
    const engine = { newSessionId, send, end: vi.fn(async (_session: string) => {}) };
    const capabilities = yield* CapabilitySettings;
    const turns = yield* Turns.make({
      engine,
      ready: yield* Latch.make(true),
      stopping: yield* Latch.make(),
      defaultModel: Effect.succeed('model'),
      accountBusy: Effect.succeed(false),
      modelFailures: yield* makeModelFailures,
      isCustomMcpConnection: () => Effect.succeed(false),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(SessionState, session),
          Layer.mock(ModelConnections, {
            prepare,
            models: Effect.succeed([{ slug: 'model', displayName: 'Model', efforts: [] }]),
            complete: () => Effect.succeed('Unused title'),
            hasProvider: Effect.succeed(true),
            provider: () => Effect.succeed(undefined),
          }),
          // Publishing would write the agent's capability file.
          Layer.succeed(
            CapabilitySettings,
            CapabilitySettings.of({ ...capabilities, publish: Effect.void }),
          ),
          Layer.mock(UsageTelemetry, {
            chat: () => Effect.void,
            toolObserver: () => Effect.succeed({ observe: () => Effect.void }),
            usageObserver: Effect.succeed({
              observe: () => Effect.void,
              usage: Effect.succeed({
                modelCalls: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
              }),
            }),
          }),
          Layer.succeed(Turns.ReplyPublisher, Turns.ReplyPublisher.of({ publishNow: Effect.void })),
        ),
      ),
    );
    const { receive, chat: chatNow } = yield* fixture({ engine, turns }, session);
    yield* receive(
      gameEvent({ type: 'say', session: 'one', chat: chat.id, text: 'Question', seq: 1, at: 1 }),
    );
    yield* Deferred.await(preparing);
    expect(prepare).toHaveBeenCalledWith('model');
    expect((yield* chatNow(chat.id))?.status).toBe('working');
    expect((yield* chatNow(chat.id))?.agentSession).toBeUndefined();
    expect(newSessionId).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    yield* receive(gameEvent({ type: 'cancel', session: 'one', chat: chat.id, seq: 2, at: 2 }));
    yield* Deferred.succeed(release, undefined);
    expect(send).not.toHaveBeenCalled();
    expect(newSessionId).not.toHaveBeenCalled();
    expect((yield* chatNow(chat.id))?.status).toBe('cancelled');
  }).pipe(Effect.provide(environment)),
);

it.effect('Stop cancels the turn in the server and keeps its session', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.receive(gameEvent({ type: 'cancel', session: 'one', chat: 'old', seq: 1, at: 1 }));
    expect(f.cancel).toHaveBeenCalledExactlyOnceWith((yield* f.state).chats[0]);
    expect(f.interrupt).not.toHaveBeenCalled();
    expect(f.end).not.toHaveBeenCalled();
  }).pipe(Effect.provide(environment)),
);

it.effect('a stale-session cancel cannot interrupt or cancel the current chat', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.receive(gameEvent({ type: 'cancel', session: 'stale', chat: 'old', seq: 1, at: 1 }));
    expect(f.interrupt).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
    expect((yield* f.state).chats[0]?.status).toBe('working');
  }).pipe(Effect.provide(environment)),
);

it.effect(
  'leaving a new empty conversation discards it while keeping conversations with activity',
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const ids = Effect.map(f.state, (state) => state.chats.map((chat) => chat.id));
      yield* f.receive(gameEvent({ type: 'new', chat: 'draft', session: 'one', seq: 20, at: 1 }));
      expect(yield* ids).toContain('draft');
      yield* f.receive(gameEvent({ type: 'select', chat: 'old', session: 'one', seq: 21, at: 2 }));
      expect(yield* ids).toEqual(['old']);
      yield* f.receive(gameEvent({ type: 'new', chat: 'used', session: 'one', seq: 22, at: 3 }));
      yield* f.edit('used', (chat) => ({
        ...chat,
        messages: [...chat.messages, { role: 'user', text: 'Hi' }],
      }));
      yield* f.receive(gameEvent({ type: 'new', chat: 'next', session: 'one', seq: 23, at: 4 }));
      expect(yield* ids).toEqual(['old', 'used', 'next']);
    }).pipe(Effect.provide(environment)),
);

it.effect('a player message starts a turn with the original chat message ID', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.receive(
      gameEvent({
        type: 'say',
        chat: 'old',
        session: 'one',
        seq: 11,
        at: 1,
        text: 'Hello',
        messageId: 'message',
      }),
    );
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.start).toHaveBeenCalledWith({
      chat: expect.objectContaining({ id: 'old' }),
      text: 'Hello',
      messageId: 'message',
      context: undefined,
    });
  }).pipe(Effect.provide(environment)),
);

it.effect('quest sync primes turn context but a new addon session cannot reuse its revision', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.edit('old', (chat) => ({ ...chat, status: 'done' }));
    const character = { status: 'available', data: { name: 'Mage', realm: 'Realm' } };
    const quests = {
      status: 'available',
      data: {
        quests: [{ id: 1492, title: 'Delivery', objectives: [], complete: true }],
        count: 1,
        truncated: false,
      },
    };
    yield* f.receive(
      gameEvent({
        type: 'quest_sync',
        session: 'one',
        seq: 10,
        at: 1,
        context: { questRevision: 1, sections: { character, quests } },
      }),
    );
    yield* f.receive(
      gameEvent({
        type: 'say',
        session: 'one',
        seq: 11,
        at: 2,
        chat: 'old',
        text: 'What next?',
        context: { questRevision: 1, sections: { character } },
      }),
    );
    expect(f.start.mock.calls.at(-1)?.[0].context).toMatchObject({ sections: { quests } });
    yield* f.receive(gameEvent({ type: 'hello', session: 'two', seq: 1, at: 3 }));
    yield* f.receive(
      gameEvent({
        type: 'say',
        session: 'two',
        seq: 2,
        at: 4,
        chat: 'fresh',
        text: 'What next?',
        context: { questRevision: 1, sections: { character } },
      }),
    );
    const context = f.start.mock.calls.at(-1)?.[0].context;
    expect(context).toMatchObject({ sections: { character } });
    expect(context).not.toMatchObject({ sections: { quests: expect.anything() } });
  }).pipe(Effect.provide(environment)),
);

it.effect("changing models keeps the chat's agent session and its visible conversation", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.edit('old', (chat) => ({
      ...chat,
      status: 'done',
      modelSettings: { model: 'chatgpt-model', effort: 'medium' },
      messages: [...chat.messages, { role: 'user', text: 'Keep this conversation' }],
    }));
    const first = 'connection:35302f8c-128a-48fb-98a1-9eb03bb71f72:anthropic/claude';
    const second = 'connection:35302f8c-128a-48fb-98a1-9eb03bb71f72:google/gemini';
    const available = [first, second].map((slug) => ({ slug, displayName: slug, efforts: [] }));
    f.models.mockReturnValue(available);
    yield* f.receive(
      gameEvent({
        type: 'chat_model_set',
        requestId: 'model-change',
        session: 'one',
        seq: 1,
        at: 1,
        chat: 'old',
        data: { model: first },
      }),
    );
    expect((yield* f.chat('old'))?.modelSettings?.model).toBe(first);
    expect((yield* f.state).modelCatalog).toEqual(available);
    const session = (yield* f.chat('old'))?.agentSession;
    expect(session).toBeDefined();
    expect((yield* f.chat('old'))?.messages[0]?.text).toBe('Keep this conversation');
    yield* f.receive(
      gameEvent({
        type: 'chat_model_set',
        requestId: 'model-change',
        session: 'one',
        seq: 2,
        at: 2,
        chat: 'old',
        data: { model: second },
      }),
    );
    expect((yield* f.chat('old'))?.modelSettings?.model).toBe(second);
    expect((yield* f.chat('old'))?.agentSession).toBe(session);
    expect(f.end).not.toHaveBeenCalled();
  }).pipe(Effect.provide(environment)),
);

it.effect('a model change waits for the reply, and an unknown model is told to the addon', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.receive(modelChange(1, 'model'));
    expect(yield* f.chat('old')).toMatchObject({
      modelError: 'Wait for this reply before changing model settings.',
      modelRequestId: 'change-1',
    });
    expect(f.models).not.toHaveBeenCalled();
    expect((yield* f.state).modelCatalog).toEqual([]);
    yield* f.edit('old', (chat) => ({ ...chat, status: 'done' }));
    yield* f.receive(modelChange(2, 'missing'));
    const refused = yield* f.chat('old');
    expect(refused?.modelRequestId).toBe('change-2');
    expect(refused?.modelError).toEqual(expect.any(String));
    expect(refused?.modelSettings).toBeUndefined();
  }).pipe(Effect.provide(environment)),
);

it.effect('reload interrupts old turns and clears character-specific commands', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.receive(gameEvent({ type: 'hello', session: 'two', seq: 1, at: 1 }));
    const state = yield* f.state;
    expect(state.chats[0]?.status).toBe('interrupted');
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.interrupt).toHaveBeenCalledTimes(1);
    expect(state.currentCharacterKey).toBeUndefined();
    expect(state.panelCommand).toBeUndefined();
    expect(state.inlineChat).toBe('');
    yield* f.receive(
      gameEvent({ type: 'say', session: 'one', chat: 'old', text: 'stale', seq: 2, at: 2 }),
    );
    expect(f.start).not.toHaveBeenCalled();
  }).pipe(Effect.provide(environment)),
);

it.effect('deleting an active conversation prevents delayed messages from recreating it', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.receive(gameEvent({ type: 'delete', session: 'one', chat: 'old', seq: 2, at: 2 }));
    yield* f.receive(
      gameEvent({ type: 'say', session: 'one', chat: 'old', text: 'late', seq: 3, at: 3 }),
    );
    expect((yield* f.state).chats).toEqual([]);
    expect(f.end).toHaveBeenCalledTimes(1);
    expect(f.start).not.toHaveBeenCalled();
  }).pipe(Effect.provide(environment)),
);

it.effect('retry reuses the failed question and ignores retries while working', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.edit('old', (chat) => ({
      ...chat,
      messages: [...chat.messages, { role: 'user', id: 'question', text: 'Which quest?' }],
      status: 'error',
    }));
    const chat = yield* f.chat('old');
    yield* f.receive(gameEvent({ type: 'retry', chat: 'old', session: 'one', seq: 11, at: 1 }));
    expect(f.start).toHaveBeenCalledWith({
      chat,
      text: 'Which quest?',
      messageId: 'question',
      context: undefined,
    });
    yield* f.edit('old', (chat) => ({ ...chat, status: 'working' }));
    yield* f.receive(gameEvent({ type: 'retry', chat: 'old', session: 'one', seq: 12, at: 1 }));
    expect(f.start).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(environment)),
);

it.effect('a packet waits for character adoption before handling its routine event', () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const adoptCharacter = vi.fn(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        calls.push('adopt');
      }),
    );
    const observe = vi.fn(() => Effect.sync(() => void calls.push('observe')));
    // Routines are on in the default catalog.
    const f = yield* fixture({ adoptCharacter, routineRepository: routinesWith({ observe }) });
    const character = {
      status: 'available',
      data: { name: 'Fedrath', realm: '', game: 'WoW Forever', guid: 'Player-1-00A' },
    };
    const handled = yield* Effect.forkChild(
      f.receive(
        gameEvent({
          type: 'routine_event',
          session: 'one',
          seq: 30,
          // The test clock's time, which a routine packet must be close to.
          at: 1,
          context: { sections: { character } },
          data: { ready: true, event: 'level_up', values: { level: 20 } },
        }),
      ),
    );
    yield* Deferred.await(started);
    expect(observe).not.toHaveBeenCalled();
    expect((yield* f.state).currentCharacterKey).toBe('old-character');
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(handled);
    const key = JSON.stringify(['WoW Forever', 'Player-1-00A']);
    expect(adoptCharacter).toHaveBeenCalledWith(
      expect.objectContaining({ key, name: 'Fedrath', guid: 'Player-1-00A' }),
    );
    expect(observe).toHaveBeenCalledWith(key, expect.anything());
    expect(calls).toEqual(['adopt', 'observe']);
  }).pipe(Effect.provide(environment)),
);

it.effect('a new game window logs why it took the server and how long the old one was idle', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.receive(gameEvent({ type: 'poll', session: 'one', seq: 1, at: 1 }));
    yield* TestClock.adjust('30 seconds');
    yield* f.receive(
      gameEvent({
        type: 'hello',
        session: 'two',
        seq: 1,
        at: 2,
        heartbeat: true,
        takeover: true,
      }),
    );
    expect((yield* f.state).activeTransport).toBe('two');
    expect(yield* testLogs('transport.session_changed')).toContainEqual(
      expect.objectContaining({ reason: 'takeover', previousIdleMs: 30_000 }),
    );
  }).pipe(Effect.provide(environment)),
);

it.effect("a quick question's first text in WoW is logged with its timing", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.receive(
      inlineStatus(1, { event: 'first_text', messageId: 'reply', totalMs: 1200, extra: true }),
    );
    yield* f.receive(inlineStatus(2, { event: 'first_text', messageId: '', totalMs: 5 }));
    yield* f.receive(inlineStatus(3, { event: 'first_text', messageId: 'late', totalMs: -1 }));
    const logged = yield* testLogs('chat.first_text_in_wow');
    expect(logged).toEqual([expect.objectContaining({ messageId: 'reply', totalMs: 1200 })]);
    expect(logged[0]).not.toHaveProperty('extra');
    expect(logged[0]).toMatchObject({ chat: 'old' });
  }).pipe(Effect.provide(environment)),
);

it.effect('other inline statuses are saved as the latest diagnostic', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtime = yield* fs.makeTempDirectoryScoped();
    const f = yield* fixture({ runtime });
    yield* TestClock.adjust('5 seconds');
    yield* f.receive(
      gameEvent({
        type: 'inline_status',
        session: 'one',
        seq: 1,
        at: 1,
        data: { event: 'shown', key: 'k', panelShown: true, error: 3 },
      }),
    );
    const file = path.join(runtime, 'inline-status.json');
    // The write is not awaited by the packet.
    yield* fs.exists(file).pipe(Effect.repeat({ until: (exists) => exists }));
    expect(yield* fs.readFileString(file).pipe(Effect.flatMap(decodeJson))).toEqual({
      at: 5000,
      event: 'shown',
      key: 'k',
      panelShown: true,
      hasReference: false,
    });
  }).pipe(Effect.scoped, Effect.provide(environment)),
);

it.effect(
  'a capability switch is acknowledged once saved, and its failure is told to the addon',
  () =>
    Effect.gen(function* () {
      const saved: [string, boolean][] = [];
      const f = yield* fixture({
        setCapability: (id, enabled) =>
          id === 'tool:broken'
            ? Effect.fail(new UnknownCapability({ id, message: 'Unknown capability: tool:broken' }))
            : Effect.sync(() => void saved.push([id, enabled])),
      });
      yield* f.receive(capabilitySwitch(1, 'tool:read_chat', false));
      expect(saved).toEqual([['tool:read_chat', false]]);
      expect((yield* f.state).capabilityAcks).toEqual({ 'tool:read_chat': 'switch-1' });
      yield* f.receive(capabilitySwitch(2, 'tool:broken', true));
      expect((yield* f.state).capabilityError).toEqual({
        requestId: 'switch-2',
        message: 'Unknown capability: tool:broken',
      });
    }).pipe(Effect.provide(environment)),
);

it.effect('memory edits answer the request that asked, and a refused edit says why', () =>
  Effect.gen(function* () {
    const update = vi.fn(() => Effect.succeed([]));
    const f = yield* fixture({
      memoryRepository: { read: () => Effect.succeed([]), update },
    });
    yield* f.receive(
      memoryRequest(1, { type: 'memory_save', slot: 'preferences', key: 'tone', text: 'Short' }),
    );
    expect(update).toHaveBeenCalledExactlyOnceWith(
      { slot: 'preferences', owner: 'local-player' },
      { operation: 'save', key: 'tone', text: 'Short' },
    );
    expect((yield* f.state).memoryView).toEqual({
      status: 'available',
      entries: [],
      requestId: 'memory-1',
    });
    yield* f.receive(memoryRequest(2, { type: 'memory_remove', slot: 'character', key: 'tone' }));
    expect((yield* f.state).memoryView).toEqual({
      status: 'unavailable',
      error: 'A fresh character identity and memory key are required',
      requestId: 'memory-2',
    });
    yield* f.receive(memoryRequest(3, { type: 'memory_save', slot: 'preferences', key: 'tone' }));
    expect((yield* f.state).memoryView).toEqual({
      status: 'unavailable',
      error: 'Memory text is required',
      requestId: 'memory-3',
    });
    yield* f.receive(memoryRequest(4, { type: 'memory_list' }));
    expect((yield* f.state).memoryView).toEqual({
      status: 'available',
      entries: [],
      requestId: 'memory-4',
    });
    expect(update).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(environment)),
);

/** The capability settings with every tool on, the settings tools included. */
const allEnabled = Effect.map(CapabilitySettings, (settings) =>
  CapabilitySettings.of({ ...settings, enabled: () => Effect.succeed(true) }),
);

/** A chat on window `one` whose reply offers to apply a settings transaction. */
const settingsOffer = (): Session => ({
  ...initialSession([
    {
      ...newChat('chat', 'one'),
      status: 'done',
      messages: [
        {
          role: 'assistant',
          id: 'reply',
          text: 'Apply these settings?',
          ui: [
            {
              id: 'apply',
              kind: 'button',
              label: 'Apply',
              action: { kind: 'apply_settings', transactionId: 'tx-1' },
            },
          ],
        },
      ],
    },
  ]),
  activeTransport: 'one',
});
const applySettings = gameEvent({
  type: 'ui_action',
  session: 'one',
  seq: 1,
  at: 1,
  chat: 'chat',
  messageId: 'reply',
  nodeId: 'apply',
});

it.effect('applied settings are told in the chat and can be undone from the reply', () =>
  Effect.gen(function* () {
    const result = { status: 'completed', data: { verified: true } };
    const request = vi.fn((_call: GameCall) => Effect.succeed(result));
    const f = yield* fixture({ request, capabilitySettings: yield* allEnabled }, settingsOffer());
    yield* f.receive(applySettings);
    expect(request).toHaveBeenCalledExactlyOnceWith({
      chat: 'chat',
      session: 'one',
      operation: {
        kind: 'act',
        action: {
          kind: 'update_settings',
          args: { operation: 'apply', transactionId: 'tx-1' },
          expectedCharacter: undefined,
        },
      },
    });
    const chat = yield* f.chat('chat');
    expect(chat).toMatchObject({ status: 'done', lastUIResult: result });
    expect(chat?.messages[0]?.ui?.at(-1)).toEqual({
      id: 'apply_undo',
      parent: undefined,
      kind: 'button',
      label: 'Undo changes',
      action: { kind: 'undo_settings', transactionId: 'tx-1' },
    });
    expect(chat?.messages.at(-1)).toEqual({
      id: expect.stringMatching(/^settings-[0-9a-f-]{36}$/),
      role: 'system',
      text: 'Settings applied. You can undo these changes.',
    });
  }).pipe(Effect.provide(environment)),
);

it.effect('settings that were not applied, or could not be, say why in the chat', () =>
  Effect.gen(function* () {
    const replies = [
      Effect.succeed({ status: 'failed', error: 'Combat lockdown' }),
      Effect.fail(new Error('No active connection for this character')),
    ];
    const f = yield* fixture(
      { request: () => replies.shift() ?? unused(), capabilitySettings: yield* allEnabled },
      settingsOffer(),
    );
    const texts = Effect.map(f.chat('chat'), (chat) =>
      chat?.messages.filter((m) => m.role === 'system').map((m) => m.text),
    );
    yield* f.receive(applySettings);
    expect(yield* texts).toEqual(['Settings were not applied: Combat lockdown']);
    expect((yield* f.chat('chat'))?.messages[0]?.ui).toHaveLength(1);
    yield* f.receive(applySettings);
    expect(yield* texts).toEqual([
      'Settings were not applied: Combat lockdown',
      'No active connection for this character',
    ]);
    expect((yield* f.chat('chat'))?.status).toBe('done');
  }).pipe(Effect.provide(environment)),
);

it.effect(
  'a settings action refused in Settings is told in the chat without reaching the game',
  () =>
    Effect.gen(function* () {
      const settings = yield* CapabilitySettings;
      const request = vi.fn(() => unused());
      const f = yield* fixture(
        {
          request,
          capabilitySettings: CapabilitySettings.of({
            ...settings,
            enabled: (id) => Effect.succeed(id !== 'tool:update_settings'),
          }),
        },
        settingsOffer(),
      );
      yield* f.receive(applySettings);
      expect(request).not.toHaveBeenCalled();
      expect(yield* f.chat('chat')).toMatchObject({ status: 'done' });
      expect((yield* f.chat('chat'))?.messages.at(-1)).toEqual({
        role: 'system',
        text: 'This tool is disabled in Settings',
      });
    }).pipe(Effect.provide(environment)),
);
