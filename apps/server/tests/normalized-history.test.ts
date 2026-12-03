import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Effect, FileSystem, Schema } from 'effect';
import { newChat } from '#/chat';
import type { Chat } from '#/session';
import { openChats, temporaryDatabase, withChats } from './storage-fixture.ts';

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function history(): Chat {
  return {
    ...newChat('rich', 'old-game'),
    title: 'Preserve 🧙 世界',
    characterKey: 'character',
    agentSession: 'private-session',
    unread: false,
    lastUsedAt: 123.25,
    modelSettings: { model: 'connection:old:model', effort: 'high' },
    lastUIResult: true,
    messages: [
      { role: 'user', text: 'One' },
      {
        id: 'duplicate',
        role: 'assistant',
        text: 'Two',
        references: {},
        parts: [{ type: 'text', text: 'Two' }],
      },
      { id: 'duplicate', role: 'system', text: 'Three' },
      { id: '', role: 'tool', text: 'Four' },
    ],
  };
}
function inspect<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return read(db);
  } finally {
    db.close();
  }
}
const loadAs = (file: string, instanceId?: string) =>
  withChats(file, (store) => store.load, instanceId === undefined ? {} : { instanceId });

layer(NodeServices.layer)('normalized chat history', (it) => {
  it.effect('JSON import preserves rich history and assigns stable storage IDs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* temporaryDatabase;
      const original = {
        ...history(),
        futureMetadata: { keep: true },
        messages: history().messages.map((m) => ({ ...m, futureField: ['keep', 1] })),
      };
      yield* fs.writeFileString(
        path.join(path.dirname(file), 'chats.json'),
        JSON.stringify([original]),
      );
      const ids = yield* withChats(file, (store) =>
        Effect.gen(function* () {
          const loaded = yield* store.load;
          expect(loaded[0]).toMatchObject(original);
          expect(loaded[0]?.messages).toEqual(original.messages);
          const ids = inspect(file, (db) =>
            db.prepare('SELECT id FROM messages ORDER BY position').all(),
          );
          expect(new Set(ids.map((r) => r.id)).size).toBe(4);
          expect(
            inspect(file, (db) =>
              db.prepare('SELECT title,status,character_key,last_used_at,extras FROM chats').get(),
            ),
          ).toMatchObject({
            title: original.title,
            status: 'idle',
            character_key: 'character',
            last_used_at: 123.25,
          });
          const extras = decodeJson(
            String(inspect(file, (db) => db.prepare('SELECT extras FROM chats').get()?.extras)),
          );
          expect(extras).toEqual({ activity: [], futureMetadata: { keep: true } });
          expect(
            inspect(file, (db) =>
              db.prepare('SELECT source_id FROM messages ORDER BY position').all(),
            ).map((r) => r.source_id),
          ).toEqual([null, 'duplicate', 'duplicate', '']);
          yield* store.save(loaded);
          return ids;
        }),
      );
      expect((yield* loadAs(file))[0]).toMatchObject(original);
      expect(
        inspect(file, (db) => db.prepare('SELECT id FROM messages ORDER BY position').all()),
      ).toEqual(ids);
    }),
  );

  it.effect('message identities survive edits, insertion, reordering, deletion and reopening', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      let chat = history();
      const edit = (messages: (messages: Chat['messages']) => Chat['messages']) => {
        chat = { ...chat, messages: messages(chat.messages) };
      };
      const rows = () =>
        inspect(file, (db) => db.prepare('SELECT id,text FROM messages ORDER BY position').all());
      const before = yield* withChats(file, (store) =>
        Effect.gen(function* () {
          yield* store.load;
          yield* store.save([chat]);
          const before = rows();
          // An edit is a new message object, which keeps the storage ID of its place.
          edit((messages) =>
            messages.map((message, index) =>
              index === 0 ? { ...message, text: 'Edited' } : message,
            ),
          );
          yield* store.save([chat]);
          expect(rows().map((r) => r.id)).toEqual(before.map((r) => r.id));
          edit((messages) => {
            const [last, ...earlier] = [...messages].reverse();
            return last ? [last, { role: 'user', text: 'Inserted' }, ...earlier] : messages;
          });
          yield* store.save([chat]);
          const changed = rows();
          expect(changed.map((r) => r.id)).toEqual([
            before[3]?.id,
            expect.any(String),
            before[2]?.id,
            before[1]?.id,
            before[0]?.id,
          ]);
          const stable = changed.map((r) => r.id);
          // New object wrappers with identical content retain the same storage IDs.
          edit((messages) => {
            const copy: Chat['messages'] = structuredClone(messages);
            return copy;
          });
          yield* store.save([chat]);
          expect(rows().map((r) => r.id)).toEqual(stable);
          edit((messages) => messages.filter((_, index) => index !== 1));
          yield* store.save([chat]);
          return before;
        }),
      );
      expect((yield* loadAs(file))[0]?.messages).toEqual(chat.messages);
      expect(rows().map((r) => r.id)).toEqual([
        before[3]?.id,
        before[2]?.id,
        before[1]?.id,
        before[0]?.id,
      ]);
    }),
  );

  it.effect('engine sessions and connection settings are private to each instance', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const chatInstances = () =>
        inspect(file, (db) =>
          Number(db.prepare('SELECT count(*) AS n FROM chat_instance_state').get()?.n),
        );
      const a = yield* openChats(file, { instanceId: 'a' });
      yield* a.load;
      const chat = history();
      yield* a.save([chat]);
      const b = yield* openChats(file, { instanceId: 'b' });
      const remote = yield* b.load;
      const [shared] = remote;
      if (!shared) throw new Error('The other instance sees the chat');
      expect(shared.messages).toEqual(chat.messages);
      expect(shared.owner).toBe('');
      expect(shared.agentSession).toBeUndefined();
      expect(shared.modelSettings).toBeUndefined();
      expect(shared.lastUIResult).toBeUndefined();
      const settings = { model: 'b-model', effort: 'low' };
      yield* b.save([
        { ...shared, agentSession: 'b-session', owner: 'b-game', modelSettings: settings },
        ...remote.slice(1),
      ]);
      const again = yield* loadAs(file, 'a');
      expect(again[0]?.agentSession).toBe('private-session');
      expect(again[0]?.modelSettings).toEqual(chat.modelSettings);
      expect(chatInstances()).toBe(2);
      expect(inspect(file, (db) => db.prepare('SELECT revision FROM chats').get()?.revision)).toBe(
        0,
      );
      const extended: Chat = {
        ...chat,
        messages: [...chat.messages, { role: 'assistant', text: 'New shared history' }],
      };
      yield* a.save([extended]);
      const refreshed = yield* loadAs(file, 'b');
      expect(refreshed[0]?.agentSession).toBeUndefined();
      expect(refreshed[0]?.modelSettings).toEqual(settings);
      expect(refreshed[0]?.messages).toEqual(extended.messages);
      yield* a.save([]);
      expect(chatInstances()).toBe(0);
    }),
  );

  for (const value of [true, false, null, 'text', [1, { nested: true }]]) {
    it.effect(`private JSON values survive import: ${JSON.stringify(value)}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        const original = { ...history(), lastUIResult: value };
        yield* fs.writeFileString(
          path.join(path.dirname(file), 'chats.json'),
          JSON.stringify([original]),
        );
        expect((yield* loadAs(file))[0]?.lastUIResult).toEqual(value);
      }),
    );
  }
});
