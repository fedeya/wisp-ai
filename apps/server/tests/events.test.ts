import { ReplyProjection } from '../src/chat/replies/projection.ts';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { applyEvent } from '../src/chat/events.ts';
import type { EngineEvent } from '@wisp/agent/engine';
import type { Chat } from '#/session';
import { rebuildHistory } from '../src/chat/history.ts';
import { settleTurn } from '../src/chat/chat-lifecycle.ts';
import { defined, first } from './support.ts';

/** A chat whose events apply as the turn runner stores them. */
function turn(fields: Partial<Chat> = {}) {
  let chat: Chat = {
    id: 'test',
    owner: 'game',
    title: 'test',
    status: 'working',
    messages: [],
    activity: [],
    ...fields,
  };
  return {
    get chat() {
      return chat;
    },
    edit(f: (chat: Chat) => Chat) {
      chat = f(chat);
    },
    apply(event: EngineEvent, parts: ReplyProjection) {
      chat = applyEvent(chat, event, parts, 0).chat;
    },
  };
}

test('UI gets tool states and final text, never hidden reasoning', () => {
  const t = turn();
  const parts = new ReplyProjection();
  t.apply(
    {
      type: 'call.requested',
      data: {
        callId: '1',
        capability: { name: 'query_character', label: 'Reading spells', kind: 'tool' },
        input: { sections: ['spells'] },
      },
    },
    parts,
  );
  assert.equal(first(t.chat.activity).status, 'running');
  assert.equal(first(t.chat.messages).tool?.inputPreview, '{"sections":["spells"]}');
  t.apply(
    {
      type: 'call.settled',
      data: { callId: '1', outcome: 'completed', output: 'Spells: ' + '❄️'.repeat(400) },
    },
    parts,
  );
  t.apply(
    {
      type: 'content.completed',
      data: { partId: 'r', kind: 'reasoning', phase: 'narration', value: 'private' },
    },
    parts,
  );
  t.apply(
    {
      type: 'content.completed',
      data: {
        partId: 'a',
        kind: 'text',
        phase: 'reply',
        value: 'Ya conocés Nova de Escarcha.',
      },
    },
    parts,
  );
  const { chat } = t;
  assert.equal(first(chat.activity).status, 'completed');
  assert.equal(chat.messages.length, 2);
  assert.equal(first(chat.messages).role, 'tool');
  assert.equal(first(chat.messages).tool?.status, 'completed');
  assert.match(first(chat.messages).tool?.resultPreview ?? '', /^Spells: .*…$/);
  assert.equal(first(chat.messages).tool?.resultPreview?.length, 720);
  assert.equal(defined(chat.messages[1]).text, 'Ya conocés Nova de Escarcha.');
});
test('tool calls stay in chronological history across subsequent turns', () => {
  const t = turn({ messages: [{ role: 'user', text: 'first' }] });
  const parts = new ReplyProjection();
  t.apply(
    {
      type: 'call.requested',
      data: { callId: 'first-tool', capability: { name: 'query_character', kind: 'tool' } },
    },
    parts,
  );
  assert.equal(
    t.chat.messages.at(-1)?.role,
    'tool',
    'the invocation is visible before any final answer',
  );
  t.apply(
    {
      type: 'content.completed',
      data: {
        partId: 'first-answer',
        kind: 'text',
        phase: 'reply',
        value: 'first answer',
      },
    },
    parts,
  );
  t.edit((chat) => ({
    ...chat,
    activity: [],
    messages: [...chat.messages, { role: 'user', text: 'second' }],
  }));
  t.apply(
    {
      type: 'content.completed',
      data: {
        partId: 'second-answer',
        kind: 'text',
        phase: 'reply',
        value: 'second answer',
      },
    },
    new ReplyProjection(),
  );
  assert.deepEqual(
    t.chat.messages.map((m) => m.role),
    ['user', 'tool', 'assistant', 'user', 'assistant'],
  );
  assert.equal(defined(t.chat.messages[1]).tool?.name, 'query_character');
});
test('new-format event history reconstructs historical tool calls without duplicating user messages', () => {
  const chat: Chat = {
    id: 'old',
    owner: 'game',
    title: 'old',
    status: 'done',
    messages: [
      { role: 'user', text: 'Question' },
      { role: 'assistant', text: 'Answer' },
    ],
    activity: [],
  };
  const restored = rebuildHistory(
    chat,
    [
      { type: 'delivery.consumed', data: { parts: [{ kind: 'text', text: 'Question' }] } },
      {
        type: 'call.requested',
        data: { callId: 'tool', capability: { name: 'query_character', kind: 'tool' } },
      },
      { type: 'call.settled', data: { callId: 'tool', outcome: 'completed' } },
      {
        type: 'content.completed',
        data: {
          partId: 'answer',
          kind: 'text',
          phase: 'reply',
          value: 'Answer',
        },
      },
    ],
    0,
  );
  assert.deepEqual(
    restored?.map((m) => m.role),
    ['user', 'tool', 'assistant'],
  );
  assert.equal(rebuildHistory(chat, [], 0), null);
});

test('a turn that stops mid-call leaves no call running', () => {
  const t = turn();
  const parts = new ReplyProjection();
  for (const callId of ['done', 'open']) {
    t.apply(
      { type: 'call.requested', data: { callId, capability: { name: 'search' }, input: {} } },
      parts,
    );
  }
  t.apply(
    { type: 'call.settled', data: { callId: 'done', outcome: 'completed', output: 'ok' } },
    parts,
  );
  const settled = settleTurn(t.chat, 'interrupted');
  assert.deepEqual(
    settled.activity.map((call) => call.status),
    ['completed', 'cancelled'],
  );
  assert.deepEqual(
    settled.messages.map((message) => message.tool?.status),
    ['completed', 'cancelled'],
  );
});
