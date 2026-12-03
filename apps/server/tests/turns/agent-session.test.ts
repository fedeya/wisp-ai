import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Effect, Stream } from 'effect';
import { sendChatTurn, withAgentSession, type AgentEngine } from '../../src/turns/agent-session.ts';
import type { TurnInput } from '@wisp/agent/engine';
import { turnInput, withConversationHistory } from '../../src/turns/context.ts';
import type { Chat } from '#/session';
import { defined, first } from '../support.ts';

function fixture(fields: Partial<Chat> = {}) {
  const state: { chat: Chat } = {
    chat: {
      id: 'chat',
      agentSession: 'old',
      title: 'Test',
      titleGenerated: true,
      owner: 'game',
      status: 'working',
      activity: [],
      messages: [
        { role: 'user', text: 'Follow this guide' },
        { role: 'assistant', text: 'We can use that guide.' },
        { role: 'system', text: 'private diagnostic' },
        { role: 'user', text: 'What is next?' },
      ],
      ...fields,
    },
  };
  const sent: { id: string; input: TurnInput }[] = [];
  let created = 0;
  const delivery = Stream.empty;
  const engine: AgentEngine = {
    newSessionId: () => 'new-' + ++created,
    send: (id, input) => {
      sent.push({ id, input });
      assert.equal(
        state.chat.agentSession,
        id,
        'server lookup must be updated before memory recall runs',
      );
      return delivery;
    },
    end: () => Effect.void,
  };
  /** Sends the turn as the runner does: the chat stores its session first. */
  const send = (input: TurnInput) => {
    const chat = withAgentSession(engine, state.chat);
    state.chat = chat;
    return sendChatTurn(engine, chat, chat.agentSession, input);
  };
  return { state, engine, sent, send, created: () => created, delivery };
}

function packedHistory(input: TurnInput) {
  assert.ok(input.history);
  return input.history;
}

test('a new session starts with bounded visible history', () => {
  const f = fixture({ agentSession: undefined });
  const input = turnInput('What is next?', undefined, f.state.chat);
  assert.equal(f.send(input), f.delivery);
  assert.equal(f.created(), 1);
  assert.equal(f.state.chat.agentSession, 'new-1');
  assert.equal(f.sent.length, 1);
  assert.deepEqual(packedHistory(first(f.sent).input), [
    { role: 'user', text: 'Follow this guide' },
    { role: 'assistant', text: 'We can use that guide.' },
  ]);
  assert.equal(first(f.sent).input.text, 'What is next?');
});

test('a new session restores assistant history from original replies instead of cached text', () => {
  const f = fixture({ agentSession: undefined });
  const markdown = '| Pieza | Estado |\n|---|---|\n| Toga | Equipada |';
  const [first, , ...rest] = f.state.chat.messages;
  f.state.chat = {
    ...f.state.chat,
    messages: [
      ...(first ? [first] : []),
      {
        role: 'assistant',
        text: '',
        rawReply: JSON.stringify({ type: 'text_delta', text: markdown }),
        streaming: false,
      },
      {
        role: 'assistant',
        text: 'obsolete cached interpretation',
        rawReply: 'Respuesta original en texto normal.',
        streaming: false,
      },
      { role: 'assistant', text: 'Legacy reply without a source.' },
      { role: 'assistant', text: 'stale content from malformed source', rawReply: '{broken' },
      { role: 'assistant', text: 'stale metadata preview', rawReply: '{"type":"no_tip"}' },
      { role: 'assistant', text: 'unfinished preview', rawReply: 'unfinished', streaming: true },
      { role: 'tool', text: 'private tool diagnostic' },
      ...rest,
    ],
  };
  const before = JSON.stringify(f.state.chat.messages);
  assert.equal(f.send(turnInput('What is next?', undefined, f.state.chat)), f.delivery);
  const input = defined(f.sent.at(-1)).input;
  assert.deepEqual(packedHistory(input), [
    { role: 'user', text: 'Follow this guide' },
    { role: 'assistant', text: markdown },
    { role: 'assistant', text: 'Respuesta original en texto normal.' },
    { role: 'assistant', text: 'Legacy reply without a source.' },
  ]);
  assert.equal(JSON.stringify(f.state.chat.messages), before);
  assert.equal(input.text, 'What is next?');
  assert.equal(f.created(), 1);
});

test('a live session is reused with the message as sent and the visible chat', () => {
  const live = fixture();
  assert.equal(live.send({ text: 'Message' }), live.delivery);
  assert.equal(live.created(), 0);
  // The engine logs the visible chat only when the session has no log yet.
  assert.deepEqual(live.sent, [
    { id: 'old', input: withConversationHistory({ text: 'Message' }, live.state.chat.messages) },
  ]);
});

test('restored original replies keep the existing history count and per-message limits', () => {
  const f = fixture({
    agentSession: undefined,
    messages: [
      ...Array.from({ length: 15 }, (_, index) => ({
        role: 'assistant' as const,
        text: '',
        rawReply: JSON.stringify({
          type: 'text_delta',
          text: String(index) + ': ' + 'x'.repeat(2500),
        }),
      })),
      { role: 'user', text: 'What is next?' },
    ],
  });
  assert.equal(f.send(turnInput('What is next?', undefined, f.state.chat)), f.delivery);
  const history = packedHistory(first(f.sent).input);
  assert.equal(history.length, 12);
  assert.ok(first(history).text.startsWith('3: '));
  assert.ok(defined(history.at(-1)).text.startsWith('14: '));
  assert.ok(history.every((message) => message.text.length === 2000));
});
