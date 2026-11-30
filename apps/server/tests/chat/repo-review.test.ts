import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { newChat } from '../../src/chat/chat-lifecycle.ts';
import { preparePrivateDatabase } from '@wisp/db/private-file';
import { temporaryDatabase, withChats } from '../storage-fixture.ts';

layer(NodeServices.layer)('ChatRepository under concurrent access', (it) => {
  it.effect(
    'startup reads chats in a write transaction: another connection writes once the read ends',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const original = {
          ...newChat('chat', 'game'),
          title: 'Original',
          agentSession: 'old-session',
          messages: [{ role: 'user' as const, text: 'Original message' }],
        };
        yield* withChats(file, (seed) => Effect.andThen(seed.load, seed.save([original])));
        const writer = yield* Effect.acquireRelease(
          Effect.sync(() => new DatabaseSync(file, { timeout: 5000 })),
          (db) => Effect.sync(() => db.close()),
        );
        // A writer that does not wait, so it reports the lock instead of blocking the thread.
        const impatient = yield* Effect.acquireRelease(
          Effect.sync(() => new DatabaseSync(file, { timeout: 0 })),
          (db) => Effect.sync(() => db.close()),
        );
        let attempt: { readonly locked: boolean; readonly error: unknown } | undefined;
        // Another connection tries to write right after the reader has read the messages.
        const prepare = DatabaseSync.prototype.prepare;
        const intercepted = vi
          .spyOn(DatabaseSync.prototype, 'prepare')
          .mockImplementation(function (this: DatabaseSync, query: string) {
            const statement = prepare.call(this, query);
            if (/\bfrom\s+["`]?messages["`]?\s+order/i.test(query)) {
              const all = statement.all;
              vi.spyOn(statement, 'all').mockImplementation((...parameters) => {
                const result = Reflect.apply(all, statement, parameters);
                if (attempt === undefined) {
                  try {
                    impatient.exec('BEGIN IMMEDIATE');
                    impatient.exec('ROLLBACK');
                    attempt = { locked: false, error: undefined };
                  } catch (error) {
                    attempt = { locked: true, error };
                  }
                }
                return result;
              });
            }
            return statement;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.restoreAllMocks()));
        yield* withChats(file, (reader) =>
          Effect.gen(function* () {
            const loaded = yield* reader.load;
            intercepted.mockRestore();
            // The read held the write lock, so no writer could start in the middle of it.
            expect(attempt?.locked).toBe(true);
            expect(String(attempt?.error)).toMatch(/database is locked/);
            // Once the read has ended, the other connection commits.
            writer.exec('BEGIN IMMEDIATE');
            writer
              .prepare("UPDATE messages SET text='Concurrent message' WHERE chat_id='chat'")
              .run();
            writer
              .prepare(
                "UPDATE chats SET title='Concurrent title', revision=revision+1 WHERE id='chat'",
              )
              .run();
            writer
              .prepare(
                "UPDATE chat_instance_state SET agent_session='new-session', history_revision=1, revision=revision+1 WHERE chat_id='chat'",
              )
              .run();
            writer.exec('COMMIT');
            const [chat] = loaded;
            const [message] = chat?.messages ?? [];
            if (!chat || !message) throw new Error('The chat loaded with its message');
            expect(chat.title).toBe('Original');
            expect(chat.agentSession).toBe('old-session');
            expect(message.text).toBe('Original message');
            const edited = {
              ...chat,
              messages: [{ ...message, text: 'Edit based on the old snapshot' }],
            };
            const stale = yield* Effect.flip(reader.save([edited, ...loaded.slice(1)]));
            expect(stale.message).toContain('another process');
          }),
        );
        expect(writer.prepare('SELECT text FROM messages').get()?.text).toBe('Concurrent message');
        expect(
          writer.prepare('SELECT agent_session FROM chat_instance_state').get()?.agent_session,
        ).toBe('new-session');
      }),
  );

  it.effect('preparing private file permissions never truncates an existing database', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const chat = {
        ...newChat('chat', 'game'),
        messages: [{ role: 'user' as const, text: 'Preserve this' }],
      };
      yield* withChats(file, (seed) => Effect.andThen(seed.load, seed.save([chat])));
      const bytes = yield* Effect.promise(() => readFile(file));
      yield* preparePrivateDatabase(file);
      expect(yield* Effect.promise(() => readFile(file))).toEqual(bytes);
      const loaded = yield* withChats(file, (reader) => reader.load);
      expect(loaded[0]?.messages).toEqual(chat.messages);
    }),
  );

  for (const kind of ['new', 'existing']) {
    it.effect.runIf(process.platform !== 'win32')(
      `database and WAL/SHM files stay owner-only with umask 0022: ${kind}`,
      () =>
        Effect.gen(function* () {
          const file = yield* temporaryDatabase;
          const source = `
            import { chmod, stat } from 'node:fs/promises';
            import { DatabaseSync } from 'node:sqlite';
            import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
            import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
            import { Effect, Layer } from 'effect';
            import * as Sql from '@wisp/db/sql-database';
            import { ChatRepository, layer } from '@wisp/server/chat-repo';
            import { newChat } from '@wisp/server/chat-lifecycle';
            process.umask(0o022);
            const file = process.argv[1];
            let existing;
            if (process.argv[2] === 'existing') {
              existing = new DatabaseSync(file);
              existing.exec('PRAGMA journal_mode=WAL; CREATE TABLE permission_probe(value TEXT);');
              for (const suffix of ['', '-wal', '-shm']) await chmod(file + suffix, 0o644);
            }
            const save = Effect.gen(function* () {
              const store = yield* ChatRepository;
              yield* store.load;
              yield* store.save([{ ...newChat('chat', 'game'), messages: [{ role: 'user', text: 'Private' }] }]);
              return yield* Effect.promise(() => Promise.all(['', '-wal', '-shm'].map(async (suffix) => (await stat(file + suffix)).mode & 0o777)));
            });
            try {
              const modes = await Effect.runPromise(save.pipe(Effect.provide(layer().pipe(
                Layer.provide(Sql.layer(file)),
                Layer.provide([NodeFileSystem.layer, NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest]),
              ))));
              console.log(JSON.stringify(modes));
            } finally { existing?.close(); }
          `;
          const { stdout } = yield* Effect.promise(() =>
            promisify(execFile)(
              process.execPath,
              ['--input-type=module', '-e', source, file, kind],
              {
                cwd: fileURLToPath(new URL('..', import.meta.url)),
                windowsHide: true,
              },
            ),
          );
          expect(JSON.parse(stdout)).toEqual([0o600, 0o600, 0o600]);
        }),
      // It starts a new Node process, which a loaded CI runner can take seconds to do.
      60_000,
    );
  }
});
