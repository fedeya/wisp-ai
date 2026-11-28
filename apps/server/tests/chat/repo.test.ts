import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Effect, Fiber, FileSystem } from 'effect';
import { TestClock } from 'effect/testing';
import type { Chat } from '../../src/chat/chat.ts';
import { newChat } from '../../src/chat/chat-lifecycle.ts';
import { migrateDesktop } from '../../src/migrations/desktop.ts';
import { openChats, temporaryDatabase, withChats } from '../storage-fixture.ts';

function chat(id = 'chat'): Chat {
  return { ...newChat(id, 'game'), messages: [{ role: 'user', text: 'Hello' }] };
}
function inspect<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return read(db);
  } finally {
    db.close();
  }
}
const countRows = (file: string, table: string) =>
  inspect(file, (db) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n));

/** A new database file, its folder and the legacy `chats.json` next to it. */
const fixture = Effect.gen(function* () {
  const file = yield* temporaryDatabase;
  const root = path.dirname(file);
  return { file, root, legacy: path.join(root, 'chats.json') };
});

const backups = (root: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readDirectory(root)).pipe(
    Effect.map((names) => names.filter((name) => name.startsWith('chats.pre-sqlite-'))),
  );

layer(NodeServices.layer)('ChatRepository', (it) => {
  it.effect('imports complete rich history once and retains byte-for-byte legacy backups', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const f = yield* fixture;
      const original = [
        {
          ...chat(),
          characterKey: '["Forever","Realm","Mage"]',
          agentSession: 'session',
          modelSettings: { model: 'luna', effort: 'high' },
          futureMetadata: { keep: true },
          messages: [
            {
              role: 'assistant',
              id: 'answer',
              text: 'Hola 🧙\n世界',
              ui: [{ id: 'detail', kind: 'text', text: 'Details' }],
              parts: [
                { type: 'text', text: 'Hola' },
                { type: 'ui', id: 'detail' },
              ],
              references: {},
              futureMessageMetadata: [1, 2, 3],
            },
          ],
        },
      ];
      const bytes = JSON.stringify(original, null, 3) + '\n';
      yield* fs.writeFileString(f.legacy, bytes);
      yield* withChats(f.file, (store) =>
        Effect.gen(function* () {
          const loaded = yield* store.load;
          expect(loaded[0]).toMatchObject(original[0] ?? {});
          expect(yield* fs.readFileString(f.legacy)).toBe(bytes);
          const saved = yield* backups(f.root);
          expect(saved).toHaveLength(1);
          expect(yield* fs.readFileString(path.join(f.root, saved[0] ?? ''))).toBe(bytes);
          expect(countRows(f.file, 'messages')).toBe(1);
          const [first] = loaded;
          if (!first) throw new Error('The chat loaded');
          first.title = 'Saved in SQLite';
          yield* store.save(loaded);
        }),
      );
      // A stale or corrupt JSON cannot replace the successfully imported database.
      yield* fs.writeFileString(f.legacy, '{stale and broken');
      yield* withChats(f.file, (reopened) =>
        Effect.gen(function* () {
          expect((yield* reopened.load)[0]?.title).toBe('Saved in SQLite');
          yield* reopened.save([]);
        }),
      );
      expect(yield* withChats(f.file, (store) => store.load)).toEqual([]);
    }),
  );

  for (const bytes of [
    '{broken',
    JSON.stringify([chat(), { ...chat('bad'), messages: [{ role: 'assistant', text: 42 }] }]),
    JSON.stringify([chat(), chat()]),
  ]) {
    it.effect(
      `invalid or duplicate legacy history is preserved without partial import: ${bytes}`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const f = yield* fixture;
          yield* fs.writeFileString(f.legacy, bytes);
          yield* withChats(f.file, (store) =>
            Effect.gen(function* () {
              expect((yield* Effect.flip(store.load)).message).toContain('preserved');
              expect((yield* Effect.flip(store.save([]))).message).toContain('Load conversations');
            }),
          );
          expect(yield* fs.readFileString(f.legacy)).toBe(bytes);
          expect(countRows(f.file, 'chats')).toBe(0);
          // Correcting the source permits a clean retry after the failed import.
          yield* fs.writeFileString(f.legacy, JSON.stringify([chat()]));
          expect(yield* withChats(f.file, (store) => store.load)).toHaveLength(1);
        }),
    );
  }

  it.effect('a failed migration rolls back all rows and retries with the existing backup', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const f = yield* fixture;
      yield* withChats(f.file, (initial) => initial.load);
      inspect(f.file, (db) =>
        db.exec(`DELETE FROM metadata;
        CREATE TRIGGER inject_failure BEFORE INSERT ON messages WHEN NEW.position = 1
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`),
      );
      const original = chat();
      original.messages.push({ role: 'user', text: 'Second message' });
      yield* fs.writeFileString(f.legacy, JSON.stringify([original]));
      const failed = yield* withChats(f.file, (store) => Effect.flip(store.load));
      expect(failed.message).toContain('preserved');
      expect(countRows(f.file, 'chats')).toBe(0);
      expect(countRows(f.file, 'metadata')).toBe(0);
      inspect(f.file, (db) => db.exec('DROP TRIGGER inject_failure'));
      expect((yield* withChats(f.file, (store) => store.load))[0]?.messages).toEqual(
        original.messages,
      );
      expect(yield* backups(f.root)).toHaveLength(1);
    }),
  );

  it.effect('empty drafts are neither restored nor saved; deletion cascades to messages', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const f = yield* fixture;
      const draft = newChat('draft', 'game');
      yield* fs.writeFileString(f.legacy, JSON.stringify([draft, chat()]));
      yield* withChats(f.file, (store) =>
        Effect.gen(function* () {
          expect((yield* store.load).map((c) => c.id)).toEqual(['chat']);
          yield* store.save([draft, chat()]);
          expect(inspect(f.file, (db) => db.prepare('SELECT id FROM chats').all())).toEqual([
            { id: 'chat' },
          ]);
          yield* store.save([]);
          expect(countRows(f.file, 'messages')).toBe(0);
        }),
      );
    }),
  );

  it.effect('restart interrupts active turns and queued saves capture independent snapshots', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const f = yield* fixture;
      yield* fs.writeFileString(
        f.legacy,
        JSON.stringify([
          {
            ...chat(),
            status: 'working',
            activity: [{ id: 'call', name: 'query_character', label: 'Read', status: 'running' }],
            messages: [
              { role: 'user', text: 'Hello' },
              {
                id: 'tool-call',
                role: 'tool',
                text: 'Read',
                tool: { id: 'call', name: 'query_character', label: 'Read', status: 'running' },
              },
            ],
            usage: {
              inputTokens: 1,
              outputTokens: 2,
              cacheReadTokens: 0,
              compactions: 0,
              compacting: true,
            },
          },
        ]),
      );
      yield* withChats(f.file, (store) =>
        Effect.gen(function* () {
          const chats = yield* store.load;
          const [first] = chats;
          if (!first) throw new Error('The chat loaded');
          expect(first.status).toBe('interrupted');
          expect(first.usage?.compacting).toBe(false);
          // The calls died with the turn; none is left running.
          expect(first.messages[1]?.tool?.status).toBe('cancelled');
          expect(first.activity.map(({ status }) => status)).not.toContain('running');
          // The first save captures its snapshot before the title changes.
          const saved = yield* Effect.forkChild(store.save(chats), { startImmediately: true });
          first.title = 'Latest';
          yield* store.save(chats);
          yield* Fiber.join(saved);
        }),
      );
      expect((yield* withChats(f.file, (store) => store.load))[0]?.title).toBe('Latest');
    }),
  );

  it.effect('streaming writes update only changed messages and preserve other conversations', () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const chats = [chat(), chat('other')];
      const [first] = chats;
      if (!first) throw new Error('The chats exist');
      yield* withChats(f.file, (store) =>
        Effect.gen(function* () {
          yield* store.load;
          yield* store.save(chats);
          inspect(f.file, (db) =>
            db.exec(`CREATE TABLE changed_messages(chat_id TEXT);
            CREATE TRIGGER message_updates AFTER UPDATE ON messages
            BEGIN INSERT INTO changed_messages VALUES(NEW.chat_id); END;`),
          );
          const [message] = first.messages;
          if (message) message.text = 'Streaming update';
          // Two changes in the same second schedule one save, a second later.
          yield* store.schedule(Effect.succeed(chats));
          yield* store.schedule(Effect.succeed(chats));
          yield* TestClock.adjust('1 second');
          yield* store.save(chats);
          expect(
            inspect(f.file, (db) => db.prepare('SELECT * FROM changed_messages').all()),
          ).toEqual([{ chat_id: 'chat' }]);
          expect(
            inspect(
              f.file,
              (db) => db.prepare("SELECT revision FROM chats WHERE id = 'other'").get()?.revision,
            ),
          ).toBe(0);
          first.messages.push({ role: 'user', text: 'Appended' });
          yield* store.save(chats);
          first.messages.splice(0, 1);
          yield* store.save(chats);
        }),
      );
      expect((yield* withChats(f.file, (store) => store.load))[0]?.messages).toEqual(
        first.messages,
      );
    }),
  );

  it.effect('a scheduled save reads the chats when it runs, a second after the first change', () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const chats = [chat()];
      yield* withChats(f.file, (store) =>
        Effect.gen(function* () {
          yield* store.load;
          yield* store.schedule(Effect.sync(() => chats));
          yield* TestClock.adjust('999 millis');
          expect(countRows(f.file, 'chats')).toBe(0);
          yield* TestClock.adjust('1 millis');
          yield* Effect.yieldNow;
          expect(countRows(f.file, 'chats')).toBe(1);
        }),
      );
    }),
  );

  it.effect('stale writes fail atomically instead of overwriting another connection', () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const first = yield* openChats(f.file);
      yield* first.load;
      yield* first.save([chat(), chat('other')]);
      const stale = yield* openChats(f.file);
      const old = yield* stale.load;
      const latest = [chat(), chat('other')];
      if (latest[0]) latest[0].title = 'Committed';
      yield* first.save(latest);
      const [oldFirst, oldSecond] = old;
      if (!oldFirst || !oldSecond) throw new Error('Both chats loaded');
      oldSecond.title = 'Must roll back';
      oldFirst.title = 'Stale';
      expect((yield* Effect.flip(stale.save(old.reverse()))).message).toContain('another process');
      const stored = yield* withChats(f.file, (store) => store.load);
      expect(stored[0]?.title).toBe('Committed');
      expect(stored[1]?.title).toBe('New conversation');
    }),
  );

  for (const kind of ['incompatible schema', 'corrupt database']) {
    // The migration retries a table it finds on the live clock.
    it.effect(`refuses ${kind} instead of silently falling back to JSON`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const f = yield* fixture;
        if (kind === 'incompatible schema') {
          inspect(f.file, (db) =>
            db.exec(
              "CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT); INSERT INTO chats VALUES ('keep', 'original')",
            ),
          );
        } else {
          yield* fs.writeFileString(f.file, 'not a SQLite file');
        }
        const original = yield* fs.readFile(f.file);
        yield* fs.writeFileString(f.legacy, JSON.stringify([chat()]));
        // The database does not open, so the repository is never built.
        const refused = yield* TestClock.withLive(
          Effect.flip(withChats(f.file, (store) => store.load)),
        );
        expect(refused).toMatchObject({ _tag: 'DatabaseError' });
        if (kind === 'incompatible schema') {
          expect(inspect(f.file, (db) => db.prepare('SELECT * FROM chats').all())).toEqual([
            { id: 'keep', title: 'original' },
          ]);
        } else {
          expect(yield* fs.readFile(f.file)).toEqual(original);
        }
      }),
    );
  }

  it.effect(
    'installation import replaces an empty workspace and snapshots WAL data without modifying the source',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const f = yield* fixture;
        const source = path.join(f.root, 'old');
        const destination = path.join(f.root, 'new');
        yield* fs.writeFileString(
          path.join(f.root, 'config.local.json'),
          JSON.stringify({ wow: 'test' }),
        );
        // The source stays open with committed WAL pages while the import copies it.
        const sourceStore = yield* openChats(path.join(source, 'runtime/wisp.sqlite'));
        yield* sourceStore.load;
        const original = { ...chat(), agentSession: 'source-session', status: 'working' as const };
        yield* sourceStore.save([original]);
        yield* fs.writeFileString(
          path.join(source, 'runtime/chats.json'),
          '{stale JSON must not override SQLite',
        );
        yield* fs.writeFileString(
          path.join(source, 'config.local.json'),
          JSON.stringify({ wow: 'test' }),
        );
        yield* withChats(path.join(destination, 'runtime/wisp.sqlite'), (empty) => empty.load);
        yield* fs.writeFileString(path.join(destination, 'runtime/chatgpt-host.json'), 'new host');
        yield* fs.writeFileString(path.join(source, 'runtime/chatgpt-host.json'), 'old host');
        // No desktop endpoint: the source database stays open.
        yield* Effect.promise(() => migrateDesktop(source, destination, ''));
        expect(yield* fs.readFileString(path.join(destination, 'runtime/chatgpt-host.json'))).toBe(
          'old host',
        );
        const chats = yield* withChats(
          path.join(destination, 'runtime/wisp.sqlite'),
          (imported) => imported.load,
        );
        expect(chats[0]?.agentSession).toBeUndefined();
        expect(chats[0]?.status).toBe('interrupted');
        expect(chats[0]?.messages).toEqual(original.messages);
        expect(
          inspect(
            path.join(source, 'runtime/wisp.sqlite'),
            (db) =>
              db.prepare('SELECT agent_session FROM chat_instance_state').get()?.agent_session,
          ),
        ).toBe('source-session');
      }),
  );
});
