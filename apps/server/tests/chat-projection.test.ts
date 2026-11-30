import { test, expect } from 'vitest';
import { Schema } from 'effect';
import { projectChats } from '../src/chat/chat-projection.ts';
import { newChat, openChat } from '../src/chat/chat-lifecycle.ts';
import { Chat, initialSession } from '#/session';
import { defined } from './support.ts';

test('routine conversations hide generated input while preserving answers and follow-up messages', () => {
  const chat: Chat = {
    ...newChat('run', 'session'),
    routineId: 'review',
    proactive: true,
    status: 'done',
    messages: [
      { role: 'user', text: 'Run this routine. Trigger data: {"level":24}' },
      { role: 'assistant', text: 'Review your new spells.' },
    ],
  };
  // Persisted runs without any new visibility metadata behave the same way.
  const restored = Schema.decodeUnknownSync(Chat)(JSON.parse(JSON.stringify(chat)));
  const state = initialSession([restored]);
  expect(defined(projectChats(state).chats[0]).messages?.map((m) => m.text)).toEqual([
    'Review your new spells.',
  ]);
  const opened = openChat(restored);
  const answered: Chat = {
    ...opened,
    messages: [
      ...opened.messages,
      { role: 'user', text: 'Which spell should I use?' },
      { role: 'assistant', text: 'Use Frostbolt.' },
    ],
  };
  const messages = defined(
    defined(projectChats({ ...initialSession([answered]), activeChat: answered.id }).chats[0])
      .messages,
  );
  expect(messages.map((m) => m.text)).toEqual([
    'Review your new spells.',
    'Which spell should I use?',
    'Use Frostbolt.',
  ]);
  expect(defined(messages[0]).id).toBe('run-message-1');
  expect(answered.messages).toHaveLength(4);
  expect(defined(answered.messages[0]).text).toContain('Trigger data:');
});

test('ordinary chats retain their initial user message', () => {
  const chat: Chat = {
    ...newChat('chat', 'session'),
    messages: [{ role: 'user', text: 'Help me with my rotation.' }],
  };
  const state = { ...initialSession([chat]), activeChat: chat.id };
  expect(defined(projectChats(state).chats[0]).messages?.[0]?.text).toBe(
    'Help me with my rotation.',
  );
});

test('rendering derives a reply from its original source and ignores an obsolete cached view', () => {
  const raw =
    '{"type":"text_delta","text":"Original: \\n\\n| Pieza | Estado |\\n|---|---|\\n| Toga | Equipada |"}';
  const chat: Chat = {
    ...newChat('raw', 'game'),
    messages: [
      {
        role: 'assistant',
        text: 'Old cached interpretation',
        rawReply: raw,
        streaming: false,
      },
    ],
  };
  const state = { ...initialSession([chat]), activeChat: chat.id };
  const before = JSON.stringify(chat);
  const first = defined(defined(defined(projectChats(state).chats[0]).messages)[0]);
  expect(first.text).toContain('Original:');
  expect(first.text).not.toContain('Old cached');
  expect(first.text).toContain('| Toga | Equipada |');
  expect(first.ui).toEqual([]);
  expect(first.parts).toEqual([{ type: 'text', text: first.text }]);
  expect(first).not.toHaveProperty('rawReply');
  expect(defined(projectChats(state).chats[0]).messages?.[0]).toEqual(first);
  expect(JSON.stringify(chat)).toBe(before);
});

test('routine traffic cannot displace ordinary chats and silent runs stay hidden', () => {
  const ordinary = newChat('ordinary', 'session', 1);
  const all: Chat[] = [ordinary];
  for (let i = 0; i < 60; i++) {
    const run: Chat = {
      ...newChat('run-' + i, 'session', 100 + i),
      routineId: 'review',
      proactive: true,
      status: 'done',
    };
    all.push(run);
    const quiet = { ...run, id: 'quiet-' + i, tipSkipped: true };
    all.push(quiet);
  }
  const state = initialSession(all);
  const chats = projectChats(state).chats;
  expect(chats.some((c) => c.id === ordinary.id)).toBe(true);
  expect(chats.filter((c) => c.routineId)).toHaveLength(40);
  expect(chats.some((c) => c.id.startsWith('quiet-'))).toBe(false);
  expect(state.chats).toHaveLength(121);
});
