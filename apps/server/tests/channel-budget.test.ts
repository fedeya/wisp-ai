import { ReplyProjection } from '../src/chat/replies/projection.ts';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { applyEvent } from '../src/chat/events.ts';
import type { EngineEvent } from '@wisp/agent/engine';
import type { Chat } from '#/session';
import { SnapshotGate } from '@wisp/wow-bridge/snapshots';
import { projectChats } from '../src/chat/chat-projection.ts';
import { initialSession, withReplyPreviews } from '#/session';
import { first } from './support.ts';

/** A working chat whose events apply as the turn runner stores them. */
function working(id: string, title: string) {
  let chat: Chat = { id, owner: 'game', title, status: 'working', activity: [], messages: [] };
  const parts = new ReplyProjection();
  return {
    parts,
    get chat() {
      return chat;
    },
    /** Applies `event` at `now`, and says whether the chat changed visibly. */
    apply(event: EngineEvent, now = 0) {
      const applied = applyEvent(chat, event, parts, now);
      chat = applied.chat;
      return applied.changed;
    },
    /** The session with this chat open, and the previews its reply published. */
    state() {
      return {
        ...withReplyPreviews(initialSession([chat]), chat.id, parts.previews()),
        activeChat: chat.id,
      };
    },
  };
}

test('invisible stream events and unchanged snapshots do not spend revisions', () => {
  const f = working('chat', 'Test');
  const gate = new SnapshotGate(100);
  const view = () => ({ session: 'game', chats: [f.chat], acks: [1], connected: true });
  assert.equal(gate.next(view())?.rev, 101);
  for (let index = 0; index < 10000; index++) {
    assert.equal(
      f.apply({ type: 'content.delta', data: { kind: 'reasoning', delta: 'private' } }),
      false,
    );
    assert.equal(gate.next(view()), null);
  }
  const call = {
    type: 'call.requested',
    data: {
      callId: 'tool',
      capability: { kind: 'tool', name: 'inspect_target', label: 'Inspecting target' },
    },
  };
  assert.equal(f.apply(call), true);
  assert.equal(gate.next(view())?.rev, 102);
  assert.equal(
    f.apply({ type: 'call.progress', data: { callId: 'tool', label: 'Inspecting target' } }),
    false,
  );
  assert.equal(gate.next(view()), null);
  assert.equal(
    f.apply({ type: 'call.settled', data: { callId: 'tool', outcome: 'completed' } }),
    true,
  );
  assert.equal(gate.next(view())?.rev, 103);
  assert.equal(
    f.apply({ type: 'call.settled', data: { callId: 'tool', outcome: 'completed' } }),
    false,
  );
  gate.invalidate();
  assert.equal(gate.next(view())?.rev, 104, 'a failed disk write must remain retryable');
});

test.each([
  { interval: 10, expectedUpdates: 2, visibleLength: 61 },
  { interval: 100, expectedUpdates: 17, visibleLength: 97 },
])(
  'deltas every $interval ms coalesce into previews while all source is saved',
  ({ interval, expectedUpdates, visibleLength }) => {
    const f = working('chat', 'Test');
    const gate = new SnapshotGate();
    const delta = 'a';
    let updates = 0;
    for (let index = 0; index < 100; index++) {
      f.apply(
        { type: 'content.delta', data: { partId: 'answer', kind: 'text', delta } },
        index * interval,
      );
      if (gate.next(projectChats(f.state()))) {
        updates++;
      }
    }
    assert.equal(updates, expectedUpdates);
    assert.equal(first(f.chat.messages).text, delta.repeat(100));
    assert.equal(
      first(projectChats(f.state()).chats).messages?.[0]?.text,
      delta.repeat(visibleLength),
    );
    assert.ok(!JSON.stringify(projectChats(f.state())).includes('rawReply'));
    assert.equal(f.parts.flush(100 * interval + 600), true);
    assert.equal(first(projectChats(f.state()).chats).messages?.[0]?.text, delta.repeat(100));
    assert.ok(gate.next(projectChats(f.state())));
    f.apply(
      {
        type: 'content.completed',
        data: { partId: 'answer', kind: 'text', value: delta.repeat(100) },
      },
      99 * interval,
    );
    assert.equal(first(projectChats(f.state()).chats).messages?.[0]?.text, 'a'.repeat(100));
    assert.ok(gate.next(projectChats(f.state())));
  },
);

test('long replies keep publishing partial previews beyond eight updates', () => {
  const f = working('long', 'Long reply');
  const gate = new SnapshotGate();
  for (let index = 0; index < 20; index++) {
    f.apply(
      { type: 'content.delta', data: { partId: 'answer', kind: 'text', delta: 'a' } },
      index * 600,
    );
    assert.ok(gate.next(projectChats(f.state())));
    assert.equal(first(projectChats(f.state()).chats).messages?.[0]?.text, 'a'.repeat(index + 1));
    assert.equal(first(f.chat.messages).streaming, true);
  }
});
