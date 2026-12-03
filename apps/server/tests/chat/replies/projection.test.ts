import { expect, it } from '@effect/vitest';
import { Effect, Exit, Fiber, Schema, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import {
  replyPresentation,
  PRESENT_UI_TOOL,
  SKIP_TIP_TOOL,
} from '@wisp/agent/contract/reply-presentation';
import { make as makeTurnReply } from '../../../src/chat/replies/turn.ts';
import { newChat } from '../../../src/chat/chat-lifecycle.ts';

import { rebuildHistory } from '../../../src/chat/history.ts';
import { replyContent } from '../../../src/chat/replies/content.ts';
import { projectChats } from '../../../src/chat/chat-projection.ts';
import { initialSession, make as makeSession, SessionState } from '#/session';
import type { Chat, Message } from '#/session';
import { defined, first } from '../../support.ts';

// Whether the presentation tool accepts `input`.
const presents = (input: unknown) =>
  Exit.isSuccess(Schema.decodeUnknownExit(replyPresentation)(input));

const panel = {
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
  references: {},
};
/** Why a presentation was not accepted. */
const rejection = <A>(accept: Effect.Effect<A, { readonly message: string }>) =>
  Effect.map(Effect.flip(accept), ({ message }) => message);

/** A turn's reply on a chat of its own, with the events it was sent. */
function fixture() {
  const started = newChat('inline', 'game');
  const session = Effect.runSync(makeSession(initialSession([started])));
  const scope = Effect.runSync(Scope.make());
  const reply = Effect.runSync(
    makeTurnReply(started).pipe(Effect.provideService(SessionState, session), Scope.provide(scope)),
  );
  const { projection } = reply;
  const events: { type: string; data: Record<string, unknown> }[] = [];
  /** Stores what `f` makes of the chat, as the turn does. */
  const edit = (f: (chat: Chat) => Chat) => void Effect.runSync(reply.edit(f));
  /** Adds a message to the chat. */
  const push = (message: Message) =>
    edit((chat) => ({ ...chat, messages: [...chat.messages, message] }));
  const emit = (type: string, data: Record<string, unknown>) => {
    events.push({ type, data });
    Effect.runSync(reply.apply({ type, data }));
  };
  const text = (partId: string, value: string) =>
    emit('content.completed', { partId, kind: 'text', value });
  const request = (callId: string, name = PRESENT_UI_TOOL) =>
    emit('call.requested', {
      callId,
      capability: { kind: 'tool', name, label: 'Presentation should stay hidden' },
    });
  const settle = (callId: string, output: unknown = panel, outcome = 'completed') =>
    emit('call.settled', { callId, output, outcome });
  const accept = (callId: string, input: unknown = panel) => reply.accept(callId, input);
  const read = (callId: string) => {
    request(callId, 'wow__query_character');
    settle(callId, {});
  };
  return {
    /** The chat as the events left it. */
    get chat() {
      return Effect.runSync(reply.chat);
    },
    /** The chat's message at `index`, failing the test when there is none. */
    message(index: number) {
      return defined(this.chat.messages[index], `Expected a message at index ${index}`);
    },
    /** The session as the events left it, reply previews included. */
    get session() {
      return Effect.runSync(session.get);
    },
    /** What the message at `index` shows, as its preview in the session says. */
    shown(index: number) {
      const message = this.message(index);
      return replyContent(message, this.session.replyPreviews.get(this.chat.id)?.get(message));
    },
    edit,
    push,
    projection,
    /** Ends the reply, as the turn does once it settles. */
    finish: () => Effect.runSync(reply.finish),
    /** Ends the turn, which drops its previews. */
    close: () => Effect.runSync(Scope.close(scope, Exit.void)),
    /** Changes the chat after the turn, as the player's actions do. */
    update: (f: (chat: Chat) => Chat) => Effect.runSync(session.updateChat(started.id, f)),
    events,
    emit,
    text,
    request,
    settle,
    accept,
    read,
  };
}

it('drops the previews when the turn ends, so a change made after it shows', () => {
  const f = fixture();
  f.edit((chat) => ({ ...chat, status: 'working' }));
  f.request('ui');
  f.settle('ui');
  f.finish();
  // The last preview's copy holds the message's components, in an equal but different array.
  f.edit((chat) => ({
    ...chat,
    status: 'done',
    messages: chat.messages.map((message) => ({ ...message, ui: [...(message.ui ?? [])] })),
  }));
  expect(f.session.replyPreviews.has(f.chat.id)).toBe(true);
  f.close();
  expect(f.session.replyPreviews.has(f.chat.id)).toBe(false);
  // A settings action offers its undo button on the reply that applied them.
  const undo = {
    id: 'apply_undo',
    kind: 'button' as const,
    label: 'Undo changes',
    action: { kind: 'undo_settings' as const, transactionId: 'tx-1' },
  };
  f.update((chat) => ({
    ...chat,
    messages: chat.messages.map((message) => ({ ...message, ui: [...(message.ui ?? []), undo] })),
  }));
  const shown = first(projectChats({ ...f.session, activeChat: f.chat.id }).chats).messages;
  expect(shown?.at(-1)?.ui?.at(-1)).toMatchObject({ label: 'Undo changes' });
});

it('keeps the published preview in the session, for each new version of its message', () => {
  const f = fixture();
  const before = f.session;
  f.emit('content.delta', { partId: 'answer', kind: 'text', delta: 'Hola' });
  // Publishing the preview stored a new session that holds it.
  expect(f.session).not.toBe(before);
  expect(f.session.replyPreviews.get(f.chat.id)?.get(f.message(0))).toMatchObject({
    kind: 'shown',
    message: { text: 'Hola' },
  });
  // Within the preview interval, a new version of the message keeps the published copy.
  f.emit('content.delta', { partId: 'answer', kind: 'text', delta: ', mundo' });
  expect(f.message(0).text).toBe('Hola, mundo');
  expect(f.shown(0)?.text).toBe('Hola');
  expect(f.session.replyPreviews.get(f.chat.id)?.size).toBe(1);
});

it('plain text streams directly, including Markdown and JSON examples, without an output protocol', () => {
  const f = fixture();
  f.emit('content.delta', {
    partId: 'answer',
    kind: 'text',
    delta: 'Hola 🧙.\n```json\n{"type":"example"}\n```',
  });
  expect(f.shown(0)?.text).toContain('Hola 🧙.');
  expect(f.shown(0)?.text).toContain('{"type":"example"}');
  f.text('answer', 'Texto final autoritativo.');
  expect(f.chat.messages).toHaveLength(1);
  expect(f.shown(0)?.text).toBe('Texto final autoritativo.');
});

it('Markdown and reference tokens reach Lua unchanged before and after late metadata', () => {
  const f = fixture();
  const source =
    '**[[ref:missing]]** `[[ref:code]]` ``tick ` [[ref:double]]``\n' +
    '~~~text\n[[ref:fenced]]\n~~~\n\\[[ref:escaped]] [[ref:late]] unfinished [[ref:';
  f.emit('content.delta', { partId: 'answer', kind: 'text', delta: source });
  const before = defined(f.shown(0));
  expect(before.text).toBe(source);
  expect(before.parts).toEqual([{ type: 'text', text: source }]);
  expect(before.references).toEqual({});
  f.request('refs');
  f.settle('refs', { references: { late: { kind: 'spell', id: 122, label: 'Nova' } } });
  const linked = defined(f.shown(0));
  expect(linked.text).toBe(source);
  expect(linked.parts).toEqual(before.parts);
  expect(linked.references?.late).toMatchObject({ id: 122 });
  expect(before.references).toEqual({});
  f.text('answer', source);
  expect(f.shown(0)).toMatchObject({ text: source, streaming: false });
  expect(f.message(0).text).toBe(source);
  expect(f.chat.activity).toEqual([]);
});

it('text, a validated presentation and subsequent text form one ordered assistant message', () => {
  const f = fixture();
  f.text('before', 'Antes.\n\n');
  f.emit('call.input', { callId: 'ui', name: PRESENT_UI_TOOL, delta: '{"nodes":[' });
  f.request('ui');
  f.emit('call.progress', { callId: 'ui', label: 'Hidden progress' });
  expect(f.message(0).ui).toEqual([]);
  f.settle('ui');
  f.text('after', '\n\nDespués.');
  expect(f.chat.activity).toEqual([]);
  expect(f.chat.messages).toHaveLength(1);
  expect(f.message(0).parts).toEqual([
    { type: 'text', text: 'Antes.\n\n' },
    { type: 'ui', id: 'comparison' },
    { type: 'text', text: '\n\nDespués.' },
  ]);
  expect(f.message(0).ui).toEqual(panel.nodes);
  expect(f.shown(0)).not.toHaveProperty('replyFormat');
});

it.effect('a comparison has live progress after prose without persisting a tool row', () =>
  Effect.gen(function* () {
    const f = fixture();
    f.edit((chat) => ({ ...chat, status: 'working' }));
    const state = () => ({ ...f.session, activeChat: f.chat.id });
    const rows = () => defined(first(projectChats(state()).chats).messages);
    f.text('before', 'I will compare the two setups.');
    f.emit('call.input', { callId: 'comparison', name: PRESENT_UI_TOOL, delta: '{"no' });
    expect(rows().map((m) => m.role)).toEqual(['assistant']);
    f.emit('call.input', { callId: 'comparison', delta: 'des":[{' });
    expect(rows().at(-1)).toMatchObject({
      role: 'tool',
      text: 'Creating panel',
      tool: { status: 'running' },
    });
    f.emit('call.input', { callId: 'comparison', delta: '"kind":"comparison"' });
    expect(rows().at(-1)?.text).toBe('Creating comparison');
    const accepting = yield* f
      .accept('comparison')
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.yieldNow;
    expect(accepting.pollUnsafe()).toBeUndefined();
    f.emit('call.requested', {
      callId: 'comparison',
      capability: { name: PRESENT_UI_TOOL, kind: 'tool' },
      input: panel,
    });
    yield* Fiber.join(accepting);
    expect(rows().at(-1)?.text).toBe('Creating comparison');
    expect(f.chat.messages.map((m) => m.role)).toEqual(['assistant']);
    f.settle('comparison');
    expect(rows().map((m) => m.role)).toEqual(['assistant']);
    expect(first(rows()).ui).toEqual(panel.nodes);
    expect(f.chat.activity).toEqual([]);
  }),
);

it('reference registration stays out of presentation progress', () => {
  const f = fixture();
  f.edit((chat) => ({ ...chat, status: 'working' }));
  const state = () => ({ ...f.session, activeChat: f.chat.id });
  f.text('before', 'Preparing the reply.');
  f.emit('call.input', { callId: 'refs', name: PRESENT_UI_TOOL, delta: '{"nodes":[],' });
  f.emit('call.requested', {
    callId: 'refs',
    capability: { name: PRESENT_UI_TOOL, kind: 'tool' },
    input: { nodes: [], references: { spell: { kind: 'spell', id: 122, label: 'Nova' } } },
  });
  expect(first(projectChats(state()).chats).messages?.map((m) => m.role)).toEqual(['assistant']);
});

it('a comparison starts showing progress after a streamed references field', () => {
  const f = fixture();
  f.edit((chat) => ({ ...chat, status: 'working' }));
  const state = () => ({ ...f.session, activeChat: f.chat.id });
  f.text('before', 'I will compare the two setups.');
  const references = Object.fromEntries(
    Array.from({ length: 45 }, (_, index) => [
      'spell' + index,
      { kind: 'spell', id: index + 1, label: 'Spell ' + index },
    ]),
  );
  f.emit('call.input', {
    callId: 'comparison',
    name: PRESENT_UI_TOOL,
    delta: '{"references":' + JSON.stringify(references) + ',"no',
  });
  expect(first(projectChats(state()).chats).messages?.map((m) => m.role)).toEqual(['assistant']);
  f.emit('call.input', { callId: 'comparison', delta: 'des":[{"kind":"comparison"' });
  expect(first(projectChats(state()).chats).messages?.at(-1)?.text).toBe('Creating comparison');
});

it('panels keep call order under out-of-order settlement and duplicate replay', () => {
  const f = fixture();
  f.request('one');
  f.request('two');
  const second = { nodes: [{ id: 'second', kind: 'stat', label: 'Level', value: '10' }] };
  f.settle('two', second);
  f.settle('one');
  f.request('one');
  f.settle('one');
  expect(f.message(0).parts).toEqual([
    { type: 'ui', id: 'comparison' },
    { type: 'ui', id: 'second' },
  ]);
  expect(f.message(0).ui).toHaveLength(2);
  expect(f.projection.hasContent).toBe(true);
});

it('invalid or failed presentations leave prose available without tool rows', () => {
  const f = fixture();
  f.text('before', 'Antes.');
  for (const [id, output, outcome] of [
    [
      'bad',
      { nodes: [{ id: 'bad', kind: 'button', label: 'Bad', action: { kind: 'lua' } }] },
      'completed',
    ],
    ['failed', panel, 'failed'],
    ['unknown', { metadata: 'never render' }, 'completed'],
  ] as const) {
    f.request(id);
    f.settle(id, output, outcome);
  }
  f.text('after', 'Después.');
  expect(f.chat.activity).toEqual([]);
  expect(f.chat.messages).toHaveLength(1);
  expect(f.message(0).ui).toEqual([]);
  expect(f.shown(0)?.text).toBe('Antes.\n\nDespués.');
});

it('updating a component preserves its first inline position and rejects identity changes', () => {
  const f = fixture();
  f.text('before', 'Antes.');
  f.request('one');
  f.settle('one');
  f.text('after', 'Después.');
  f.request('update');
  const updated = { ...panel, nodes: [{ ...panel.nodes[0], title: 'Actualizado' }] };
  f.settle('update', updated);
  expect(f.message(0).parts?.map((part) => part.type)).toEqual(['text', 'ui', 'text']);
  expect(f.message(0).ui).toEqual(updated.nodes);
  f.request('change-kind');
  f.settle('change-kind', { nodes: [{ id: 'comparison', kind: 'text', text: 'Wrong type' }] });
  expect(f.message(0).ui).toEqual(updated.nodes);
});

it.effect(
  'an update after an ordinary tool changes the original panel without duplicating it',
  () =>
    Effect.gen(function* () {
      const f = fixture();
      f.text('before', 'Antes.');
      f.request('one');
      const first = { nodes: [{ id: 'summary', kind: 'stat', label: 'DPS', value: '10' }] };
      f.settle('one', yield* f.accept('one', first));
      f.read('read');
      f.text('after', 'Con los datos nuevos.');
      f.request('update');
      const updated = { nodes: [{ ...first.nodes[0], value: '20' }] };
      f.settle('update', yield* f.accept('update', updated));
      expect(f.chat.messages.map((message) => message.role)).toEqual([
        'assistant',
        'tool',
        'assistant',
      ]);
      expect(f.message(0).parts).toEqual([
        { type: 'text', text: 'Antes.' },
        { type: 'ui', id: 'summary' },
      ]);
      expect(f.message(0).ui).toEqual(updated.nodes);
      expect(f.message(2).ui).toEqual([]);
      expect(f.message(2).parts).toEqual([{ type: 'text', text: 'Con los datos nuevos.' }]);
      expect(f.chat.activity).toHaveLength(1);
    }),
);

it.effect(
  'a mixed presentation routes existing panels and new children to their original message',
  () =>
    Effect.gen(function* () {
      const f = fixture();
      const root = { id: 'summary', kind: 'card' };
      const child = { id: 'value', parent: 'summary', kind: 'stat', label: 'DPS', value: '10' };
      f.request('one');
      f.settle('one', yield* f.accept('one', { nodes: [root, child] }));
      f.read('read');
      f.request('mixed');
      const updated = { ...child, value: '20' };
      const added = { id: 'detail', parent: 'summary', kind: 'text', text: 'Verified update' };
      const fresh = { id: 'new-panel', kind: 'stat', label: 'Level', value: '10' };
      f.settle('mixed', yield* f.accept('mixed', { nodes: [root, updated, added, fresh] }));
      expect(f.message(0).ui).toEqual([root, updated, added]);
      expect(f.message(0).parts).toEqual([{ type: 'ui', id: 'summary' }]);
      expect(f.message(2).ui).toEqual([fresh]);
      expect(f.message(2).parts).toEqual([{ type: 'ui', id: 'new-panel' }]);
    }),
);

it.effect.each([
  [{ id: 'summary', kind: 'text', text: 'Changed kind' }],
  [
    { id: 'other', kind: 'card' },
    { id: 'value', parent: 'other', kind: 'stat', label: 'DPS', value: '20' },
  ],
])('component identity stays immutable across ordinary tools (%j)', (nodes) =>
  Effect.gen(function* () {
    const f = fixture();
    f.request('one');
    const first = {
      nodes: [
        { id: 'summary', kind: 'card' },
        { id: 'value', parent: 'summary', kind: 'stat', label: 'DPS', value: '10' },
      ],
    };
    f.settle('one', yield* f.accept('one', first));
    f.read('read');
    f.request('conflict');
    expect(yield* rejection(f.accept('conflict', { nodes }))).toContain(
      'cannot change kind or parent',
    );
    expect(f.message(0).ui).toEqual(first.nodes);
  }),
);

it.effect.each([
  { count: 47, size: 1, error: '48 components' },
  { count: 8, size: 2800, error: 'combined presentation is too large' },
])(
  'updates charge component and byte budgets to the owning message ($error)',
  ({ count, size, error }) =>
    Effect.gen(function* () {
      const f = fixture();
      const root = { id: 'summary', kind: 'card' };
      const first = {
        nodes: [
          root,
          ...Array.from({ length: count }, (_, index) => ({
            id: 'child' + index,
            parent: 'summary',
            kind: 'text',
            text: 'x'.repeat(size),
          })),
        ],
      };
      f.request('one');
      f.settle('one', yield* f.accept('one', first));
      f.read('read');
      f.request('overflow');
      expect(
        yield* rejection(
          f.accept('overflow', {
            nodes: [
              root,
              {
                id: 'extra',
                parent: 'summary',
                kind: 'text',
                text: 'x'.repeat(size),
              },
            ],
          }),
        ),
      ).toContain(error);
      expect(f.message(0).ui).toEqual(first.nodes);
      expect(f.message(2).ui).toEqual([]);
    }),
);

it.effect(
  'pending components cannot acquire different owners before their first successful presentation',
  () =>
    Effect.gen(function* () {
      const f = fixture();
      f.request('one');
      const accepted = yield* f.accept('one');
      f.read('read');
      f.request('two');
      expect(yield* rejection(f.accept('two'))).toContain('pending in another message');
      f.settle('two', undefined, 'failed');
      f.settle('one', accepted);
      f.request('retry');
      const updated = {
        ...panel,
        nodes: [{ ...panel.nodes[0], title: 'Updated after settlement' }],
      };
      f.settle('retry', yield* f.accept('retry', updated));
      expect(f.message(0).ui).toEqual(updated.nodes);
      expect(f.message(2).ui).toEqual([]);
    }),
);

it.effect('late cross-message updates preserve ownership, newest values and replay', () =>
  Effect.gen(function* () {
    const f = fixture();
    f.push({ id: 'user', role: 'user', text: 'Compará' });
    f.events.push({
      type: 'delivery.consumed',
      data: { parts: [{ kind: 'text', text: 'Compará' }] },
    });
    f.request('one');
    f.settle('one', yield* f.accept('one'));
    f.read('read');
    f.request('slow');
    const slow = yield* f.accept('slow', {
      ...panel,
      nodes: [{ ...panel.nodes[0], title: 'Older update' }],
    });
    f.read('read-again');
    f.request('fast');
    const fast = yield* f.accept('fast', {
      ...panel,
      nodes: [{ ...panel.nodes[0], title: 'Latest update' }],
    });
    f.settle('fast', fast);
    f.settle('slow', slow);
    const presentations = f.chat.messages.filter((message) => message.ui?.length);
    expect(presentations).toHaveLength(1);
    expect(first(presentations).id).toBe('presentation-one');
    expect(first(presentations).ui).toEqual(fast.nodes);
    expect(rebuildHistory(f.chat, f.events, 0)?.map((message) => replyContent(message))).toEqual(
      f.chat.messages.map((message) => replyContent(message)),
    );
  }),
);

it.effect('component ownership resets on a new turn without changing the previous reply', () =>
  Effect.gen(function* () {
    const f = fixture();
    f.request('one');
    f.settle('one', yield* f.accept('one'));
    const original = f.message(0);
    f.emit('turn.started', { turnId: 'next' });
    f.push({ role: 'user', text: 'Next question' });
    f.request('new');
    const next = { nodes: [{ id: 'comparison', kind: 'text', text: 'A new component' }] };
    f.settle('new', yield* f.accept('new', next));
    expect(original.ui).toEqual(panel.nodes);
    expect(f.message(0).ui).toEqual(panel.nodes);
    expect(f.chat.messages.at(-1)?.ui).toEqual(next.nodes);
    expect(f.chat.messages.at(-1)?.parts).toEqual([{ type: 'ui', id: 'comparison' }]);
  }),
);

it('verified references register silently, resolve prose and cannot change meaning', () => {
  const f = fixture();
  f.request('refs');
  f.settle('refs', { references: { nova: { kind: 'spell', id: 122, label: 'Nova' } } });
  expect(f.shown(0)).toBeNull();
  f.text('answer', 'Usá [[ref:nova]]. `[[ref:example]]`');
  expect(f.shown(0)?.text).toBe('Usá [[ref:nova]]. `[[ref:example]]`');
  f.request('conflict');
  f.settle('conflict', { references: { nova: { kind: 'spell', id: 999, label: 'Wrong' } } });
  expect(f.message(0).references?.nova).toMatchObject({ id: 122 });
});

it.effect('acceptance waits for ordered events and publishes only a successful settlement', () =>
  Effect.gen(function* () {
    const f = fixture();
    f.push({ id: 'user', role: 'user', text: 'Compará' });
    f.events.push({
      type: 'delivery.consumed',
      data: { parts: [{ kind: 'text', text: 'Compará' }] },
    });
    const accepted = yield* f.accept('ui').pipe(Effect.forkChild({ startImmediately: true }));
    f.emit('turn.started', { turnId: 'turn' });
    f.text('before', 'Antes.');
    f.request('ui');
    const output = yield* Fiber.join(accepted);
    expect(output).toEqual(panel);
    expect(f.chat.messages.at(-1)?.ui).toEqual([]);
    expect(yield* f.accept('ui')).toEqual(panel);
    expect(
      yield* rejection(f.accept('ui', { nodes: [{ id: 'other', kind: 'text', text: 'Changed' }] })),
    ).toContain('different payload');
    f.settle('ui', output);
    f.text('after', 'Después.');
    expect(f.chat.messages.at(-1)?.parts?.map((part) => part.type)).toEqual(['text', 'ui', 'text']);
    const restored = defined(rebuildHistory(f.chat, f.events, 0));
    expect(restored.map((message) => replyContent(message))).toEqual(
      f.chat.messages.map((message) => replyContent(message)),
    );
  }),
);

it.effect(
  'reference conflicts reject before acknowledgement, including concurrent reservations',
  () =>
    Effect.gen(function* () {
      const f = fixture();
      const first = { references: { nova: { kind: 'spell', id: 122, label: 'Nova' } } };
      const conflict = { references: { nova: { kind: 'spell', id: 999, label: 'Other' } } };
      f.request('one');
      const accepted = yield* f.accept('one', first);
      f.request('two');
      expect(yield* rejection(f.accept('two', conflict))).toContain(
        'already identifies something else',
      );
      f.settle('one', accepted);
      expect(yield* rejection(f.accept('two', conflict))).toContain(
        'already identifies something else',
      );
      f.settle('two', undefined, 'failed');
      f.request('repair');
      const repaired = yield* f.accept('repair', {
        references: { other: conflict.references.nova },
      });
      f.settle('repair', repaired);
      expect(f.message(0).references).toMatchObject({
        nova: { id: 122 },
        other: { id: 999 },
      });
    }),
);

const spell = (id: number, label: string) => ({ kind: 'spell', id, label });

it.effect('references named like Object members are accepted and kept apart from each other', () =>
  Effect.gen(function* () {
    const f = fixture();
    const references = {
      toString: spell(100, 'toString'),
      valueOf: spell(101, 'valueOf'),
      hasOwnProperty: spell(102, 'hasOwnProperty'),
      isPrototypeOf: spell(103, 'isPrototypeOf'),
    };
    f.request('one');
    const first = yield* f.accept('one', { references });
    f.settle('one', first);
    // The same reference again is not a conflict; a different one is.
    f.request('again');
    f.settle(
      'again',
      yield* f.accept('again', { references: { toString: spell(100, 'toString') } }),
    );
    f.request('conflict');
    expect(
      yield* rejection(
        f.accept('conflict', {
          references: { valueOf: spell(999, 'Other') },
        }),
      ),
    ).toBe('Reference "valueOf" already identifies something else. Use a new key.');
    expect(f.message(0).references).toEqual(references);
    expect(Object.keys(f.message(0).references ?? {})).toEqual(Object.keys(references));
  }),
);

it('keeps rejecting reference keys that are reserved or would reach the prototype', () => {
  for (const key of ['constructor', 'prototype', '__proto__']) {
    // `fromEntries` makes `__proto__` an own key, as JSON parsing does.
    const references = Object.fromEntries([[key, { kind: 'spell', id: 1, label: 'A' }]]);
    expect(presents({ references })).toBe(false);
  }
});

it.effect('failed calls release reservations and never publish accepted content', () =>
  Effect.gen(function* () {
    const f = fixture();
    f.text('before', 'Texto disponible.');
    f.request('failed');
    yield* f.accept('failed');
    f.settle('failed', panel, 'failed');
    expect(f.message(0).ui).toEqual([]);
    expect(yield* rejection(f.accept('failed'))).toContain('already finished');
    f.request('replacement');
    const replacement = { nodes: [{ id: 'comparison', kind: 'text', text: 'Now available' }] };
    f.settle('replacement', yield* f.accept('replacement', replacement));
    expect(f.message(0).ui).toEqual(replacement.nodes);
    expect(f.chat.activity).toEqual([]);
  }),
);

it.effect(
  'acceptance rejects component conflicts and aggregate limits before returning success',
  () =>
    Effect.gen(function* () {
      const f = fixture();
      f.request('one');
      yield* f.accept('one');
      f.request('kind');
      expect(
        yield* rejection(
          f.accept('kind', { nodes: [{ id: 'comparison', kind: 'text', text: 'Changed kind' }] }),
        ),
      ).toContain('cannot change kind or parent');
      f.request('large');
      const full = {
        nodes: Array.from({ length: 48 }, (_, i) => ({ id: 'node' + i, kind: 'card' })),
      };
      expect(yield* rejection(f.accept('large', full))).toContain('48 components');
      f.settle('one', undefined, 'failed');
      f.settle('large', yield* f.accept('large', full));
      f.request('extra');
      expect(yield* rejection(f.accept('extra'))).toContain('48 components');
    }),
);

it.effect('reference and byte budgets include pending calls and existing message groups', () =>
  Effect.gen(function* () {
    const f = fixture();
    const references = Object.fromEntries(
      Array.from({ length: 64 }, (_, i) => ['r' + i, { kind: 'spell', id: i + 1, label: 'Spell' }]),
    );
    f.request('refs');
    yield* f.accept('refs', { references });
    f.request('more-refs');
    expect(
      yield* rejection(
        f.accept('more-refs', {
          references: { extra: { kind: 'spell', id: 100, label: 'Extra' } },
        }),
      ),
    ).toContain('64 references');
    f.settle('refs', undefined, 'failed');
    const large = {
      nodes: Array.from({ length: 30 }, (_, i) => ({
        id: 'n' + i,
        kind: 'text',
        text: 'x'.repeat(700),
      })),
    };
    f.request('large');
    f.settle('large', yield* f.accept('large', large));
    f.request('ordinary', 'wow__query_character');
    f.settle('ordinary', {});
    f.request('global-refs');
    const longReferences = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [
        'r' + i,
        { kind: 'spell', id: i + 1, label: 's'.repeat(100) },
      ]),
    );
    expect(yield* rejection(f.accept('global-refs', { references: longReferences }))).toContain(
      'combined presentation is too large',
    );
  }),
);

it.effect('waiting acceptance stops when its caller is interrupted or the turn finishes', () =>
  Effect.gen(function* () {
    const f = fixture();
    const cancelled = yield* f
      .accept('cancelled')
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Fiber.interrupt(cancelled);
    expect(Exit.hasInterrupts(yield* Fiber.await(cancelled))).toBe(true);
    // A request after the caller left accepts nothing.
    f.request('cancelled');
    expect(f.chat.messages.at(-1)?.ui).toEqual([]);
    const late = yield* rejection(f.accept('late')).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    f.finish();
    expect(yield* Fiber.join(late)).toBe('The presentation turn has finished.');
    expect(yield* rejection(f.accept('after'))).toBe('The presentation turn has finished.');
    f.emit('turn.started', { turnId: 'next' });
    f.request('new');
    expect(yield* f.accept('new')).toEqual(panel);
  }),
);

it.effect('waiting acceptance gives up after five seconds without its requested event', () =>
  Effect.gen(function* () {
    const f = fixture();
    const waiting = yield* rejection(f.accept('slow')).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust('4999 millis');
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust('1 millis');
    expect(yield* Fiber.join(waiting)).toBe(
      'The reply did not request this presentation within 5 seconds.',
    );
    // The call still settles as the projection reads it; only its acceptance gave up.
    f.request('slow');
    expect(yield* f.accept('slow')).toEqual(panel);
  }),
);

it.effect('a new turn rejects a call of the previous one that is still waiting', () =>
  Effect.gen(function* () {
    const f = fixture();
    f.text('before', 'Antes.');
    const waiting = yield* rejection(f.accept('old')).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    f.emit('turn.started', { turnId: 'next' });
    f.request('old');
    expect(yield* Fiber.join(waiting)).toBe('The presentation turn has finished.');
  }),
);

it('ordinary tool calls remain chronological and visible between response segments', () => {
  const f = fixture();
  f.text('before', 'Reviso tu equipo.');
  f.request('read', 'wow__query_character');
  f.settle('read', {});
  f.text('answer', 'Estas son las diferencias.');
  f.request('ui');
  f.settle('ui');
  f.text('after', 'Mi recomendación.');
  expect(f.chat.messages.map((message) => message.role)).toEqual([
    'assistant',
    'tool',
    'assistant',
  ]);
  expect(f.chat.activity).toHaveLength(1);
  expect(f.message(2).parts?.map((part) => part.type)).toEqual(['text', 'ui', 'text']);
});

it('the shared projection replays interleaved content, resetting reference keys on new turns', () => {
  const f = fixture();
  f.push({ id: 'inline-user-1', role: 'user', text: 'Compará' });
  f.events.push({
    type: 'delivery.consumed',
    data: { parts: [{ kind: 'text', text: 'Compará' }] },
  });
  f.text('before', 'Antes.');
  f.request('ui');
  f.settle('ui');
  f.text('after', 'Después.');
  const replayed = defined(rebuildHistory(f.chat, f.events, 0));
  expect(replayed).not.toBeNull();
  expect(replayed.map((message) => replyContent(message))).toEqual(
    f.chat.messages.map((message) => replyContent(message)),
  );
  f.emit('turn.started', { turnId: 'next' });
  f.push({ role: 'user', text: 'Otra pregunta' });
  f.request('next-refs');
  f.settle('next-refs', { references: { nova: { kind: 'spell', id: 999, label: 'Other' } } });
  f.text('next-answer', '[[ref:nova]]');
  expect(f.chat.messages.at(-1)?.references?.nova).toMatchObject({ id: 999 });
  expect(f.message(1).references).toEqual({});
});

it('the silent no-tip tool only suppresses automatic suggestions and stays hidden', () => {
  for (const automatic of [true, false]) {
    const f = fixture();
    f.edit((chat) => ({ ...chat, proactive: automatic }));
    f.request('skip', SKIP_TIP_TOOL);
    f.settle('skip', { skipped: true });
    expect(f.projection.noTip).toBe(automatic);
    expect(f.chat.messages).toEqual([]);
    expect(f.chat.activity).toEqual([]);
  }
});

it('presentation validation rejects broken trees, invalid comparison identities and payload limits', () => {
  for (const nodes of [
    [{ id: 'x', kind: 'card', parent: 'missing' }],
    [
      { id: 'x', kind: 'card' },
      { id: 'x', kind: 'card' },
    ],
    [{ ...panel.nodes[0], winner: 'missing' }],
    [{ id: 'x', kind: 'slider', label: 'Bad', min: 5, max: 1, step: 1, value: 2 }],
    [{ id: 'x', kind: 'reference', reference: 'missing' }],
  ]) {
    expect(presents({ nodes })).toBe(false);
  }
  expect(
    presents({
      nodes: Array.from({ length: 49 }, (_, i) => ({ id: 'x' + i, kind: 'card' })),
    }),
  ).toBe(false);
  expect(presents({ nodes: [], references: {} })).toBe(false);
  expect(Schema.decodeUnknownSync(replyPresentation)(panel)).toEqual(panel);
});
