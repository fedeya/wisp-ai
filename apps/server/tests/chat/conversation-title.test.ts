import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { Chat } from '#/session';
import { conversationTitle } from '../../src/chat/conversation-title.ts';
import { defined } from '../support.ts';
import { applyEvent } from '../../src/chat/events.ts';
import { ReplyProjection } from '../../src/chat/replies/projection.ts';

test('conversation naming updates stay out of game activity and titles are bounded plain text', () => {
  const chat: Chat = {
    id: 'test',
    title: 'New conversation',
    status: 'working',
    owner: 'game',
    activity: [],
    messages: [],
  };
  const parts = new ReplyProjection();
  const requested = applyEvent(
    chat,
    {
      type: 'call.requested',
      data: { callId: 'title', capability: { name: 'wisp__set_conversation_title', kind: 'tool' } },
    },
    parts,
    0,
  ).chat;
  const settled = applyEvent(
    requested,
    { type: 'call.settled', data: { callId: 'title', outcome: 'completed' } },
    parts,
    0,
  ).chat;
  assert.deepEqual(settled.activity, []);
  assert.deepEqual(settled.messages, []);
  assert.equal(conversationTitle('  Ruta\n por Durotar | '), 'Ruta por Durotar');
  assert.equal(conversationTitle(' '.repeat(100)), undefined);
  assert.equal([...defined(conversationTitle('🧙'.repeat(80)))].length, 60);
});
