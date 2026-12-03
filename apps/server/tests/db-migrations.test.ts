import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { vi } from 'vitest';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrate } from 'drizzle-orm/node-sqlite/migrator';
import { Effect, FileSystem, Schema } from 'effect';
import { migrationsFolder } from '@wisp/db/migrate';
import * as Sql from '@wisp/db/sql-database';
import { newChat } from '#/chat';
import { temporaryDatabase, withChats } from './storage-fixture.ts';

const decodeStdout = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const migrations = (await readdir(migrationsFolder)).length;

/** Opens and migrates `file` as Wisp starts up, with `folder`'s migrations, then closes it. */
const startup = (file: string, folder = migrationsFolder) => Effect.scoped(Sql.make(file, folder));

/** A connection of the test's own to `file`, closed with its scope. */
const connection = (file: string, options = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(file, options)),
    (db) => Effect.sync(() => db.close()),
  );

const count = (db: DatabaseSync, query: string) => Number(db.prepare(query).get()?.n);

/** A copy of the migrations in the test's folder, with `extra` ones added. */
const migrationsWith = Effect.fnUntraced(function* (
  root: string,
  extra: Record<string, string> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const folder = path.join(root, 'migrations-' + Object.keys(extra).join('-'));
  yield* fs.copy(migrationsFolder, folder);
  for (const [name, sql] of Object.entries(extra)) {
    yield* fs.makeDirectory(path.join(folder, name));
    yield* fs.writeFileString(path.join(folder, name, 'migration.sql'), sql);
  }
  return folder;
});

// Migrations retry lock contention on the live clock, so these tests run without the TestClock.
layer(NodeServices.layer, { excludeTestServices: true })('database migrations', (it) => {
  it.effect(
    'the official Drizzle migrator creates the complete schema and shares its journal with Wisp',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        const root = path.dirname(file);
        const database = yield* connection(file);
        const names = (yield* fs.readDirectory(migrationsFolder)).sort();
        expect(names[0]).toMatch(/_initial$/);
        yield* startup(file);
        const tables = database
          .prepare('PRAGMA table_list')
          .all()
          .filter((table) => !String(table.name).startsWith('sqlite_'));
        expect(tables.map((table) => table.name).sort()).toEqual([
          '__drizzle_migrations',
          'agent_entries',
          'agent_sessions',
          'chat_instance_state',
          'chats',
          'memory_entries',
          'memory_scopes',
          'messages',
          'metadata',
          'panels',
          'routine_runs',
          'routines',
        ]);
        expect(
          tables
            .filter((table) => table.name !== '__drizzle_migrations')
            .every((table) => table.strict === 1),
        ).toBe(true);
        const chat = {
          ...newChat('existing', 'game'),
          messages: [{ role: 'user' as const, text: 'Keep this 🧙' }],
        };
        yield* withChats(file, (store) => Effect.andThen(store.load, store.save([chat])));
        const before = database.prepare('SELECT * FROM chats').all();
        migrate(drizzle({ client: database }), { migrationsFolder });
        expect(database.prepare('SELECT * FROM chats').all()).toEqual(before);
        expect(database.prepare('SELECT role, text FROM messages').get()).toEqual(chat.messages[0]);
        expect(count(database, 'SELECT count(*) AS n FROM __drizzle_migrations')).toBe(migrations);
        const folder = yield* migrationsWith(root, {
          '20980101000000_next': 'CREATE TABLE next_feature(id INTEGER PRIMARY KEY) STRICT;',
        });
        yield* startup(file, folder);
        migrate(drizzle({ client: database }), { migrationsFolder: folder });
        expect(count(database, 'SELECT count(*) AS n FROM __drizzle_migrations')).toBe(
          migrations + 1,
        );
        const failing = path.join(folder, '20990101000000_failure');
        yield* fs.makeDirectory(failing);
        yield* fs.writeFileString(
          path.join(failing, 'migration.sql'),
          'CREATE TABLE should_rollback(id INTEGER);\n--> statement-breakpoint\nINVALID SQL;',
        );
        const failed = yield* Effect.flip(startup(file, folder));
        expect(failed).toMatchObject({ _tag: 'DatabaseError', operation: 'migrate' });
        expect(
          database.prepare("SELECT name FROM sqlite_master WHERE name='should_rollback'").get(),
        ).toBeUndefined();
        expect(count(database, 'SELECT count(*) AS n FROM __drizzle_migrations')).toBe(
          migrations + 1,
        );
        expect(database.prepare('SELECT * FROM chats').all()).toEqual(before);
      }),
  );

  it.effect('a failed initial migration rolls back every table and can retry', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* temporaryDatabase;
      const folder = yield* migrationsWith(path.dirname(file));
      const [name] = yield* fs.readDirectory(folder);
      const migration = path.join(folder, name ?? '', 'migration.sql');
      yield* fs.writeFileString(
        migration,
        (yield* fs.readFileString(migration)) + '\n--> statement-breakpoint\nINVALID SQL;',
      );
      yield* Effect.flip(startup(file, folder));
      const database = yield* connection(file);
      expect(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([
        { name: '__drizzle_migrations' },
      ]);
      expect(count(database, 'SELECT count(*) AS n FROM __drizzle_migrations')).toBe(0);
      yield* startup(file);
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(count(database, 'SELECT count(*) AS n FROM __drizzle_migrations')).toBe(migrations);
    }),
  );

  it.effect(
    'unrecognized pre-release tables are preserved instead of being adopted or replaced',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const database = yield* connection(file);
        database.exec(
          "CREATE TABLE chats(id TEXT PRIMARY KEY, metadata TEXT); INSERT INTO chats VALUES('keep', 'original');",
        );
        yield* Effect.flip(startup(file));
        expect(database.prepare('SELECT * FROM chats').all()).toEqual([
          { id: 'keep', metadata: 'original' },
        ]);
        expect(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual(
          [{ name: 'chats' }, { name: '__drizzle_migrations' }],
        );
      }),
  );

  it.effect(
    'startup succeeds when another connection commits after Drizzle reads the empty journal',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const fs = yield* FileSystem.FileSystem;
        const first = yield* connection(file);
        const second = yield* connection(file);
        const folder = path.join(path.dirname(file), 'failed-migrations', '20990101000000_failure');
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* fs.writeFileString(path.join(folder, 'migration.sql'), 'INVALID SQL;');
        // Let Drizzle create its own empty journal before either startup applies SQL.
        expect(() =>
          migrate(drizzle({ client: first }), { migrationsFolder: path.dirname(folder) }),
        ).toThrow();
        // Another startup commits the migrations as this one begins its transaction.
        let competingStartup = false;
        const prepare = DatabaseSync.prototype.prepare;
        vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
          this: DatabaseSync,
          query: string,
        ) {
          if (/^BEGIN/i.test(query.trim()) && !competingStartup) {
            competingStartup = true;
            migrate(drizzle({ client: second }), { migrationsFolder });
          }
          return prepare.call(this, query);
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.restoreAllMocks()));
        yield* startup(file);
        expect(competingStartup).toBe(true);
        expect(count(first, 'SELECT count(*) AS n FROM __drizzle_migrations')).toBe(migrations);
        expect(first.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      }),
  );

  it.effect('startup retries WAL activation while another process holds a read lock', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      // The reader runs in a process of its own: SQLite's busy wait blocks this one.
      const source = `
        import { DatabaseSync } from 'node:sqlite';
        const reader = new DatabaseSync(process.argv[1]);
        reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema;');
        console.log('locked');
        setTimeout(() => { reader.exec('COMMIT;'); reader.close(); }, 250);
      `;
      const reader = spawn(process.execPath, ['--input-type=module', '-e', source, file], {
        windowsHide: true,
      });
      const exited = Effect.callback<void>((resume) => {
        reader.once('exit', () => resume(Effect.void));
      });
      yield* Effect.callback<void>((resume) => {
        reader.stdout.once('data', () => resume(Effect.void));
      });
      const mode = yield* Effect.scoped(
        Effect.flatMap(Sql.make(file), ({ db }) => db.$client`PRAGMA journal_mode`),
      );
      expect(mode).toEqual([{ journal_mode: 'wal' }]);
      yield* exited;
    }),
  );

  it.effect(
    'three processes can migrate and import the same database simultaneously',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        const legacy = [
          { ...newChat('legacy', 'game'), messages: [{ role: 'user', text: 'Import once' }] },
        ];
        yield* fs.writeFileString(
          path.join(path.dirname(file), 'chats.json'),
          JSON.stringify(legacy),
        );
        const source = `
        import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
        import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
        import { Effect, Layer } from 'effect';
        import * as Sql from '@wisp/db/sql-database';
        import { ChatRepository, layer } from '@wisp/server/chat-repo';
        const load = Effect.flatMap(ChatRepository, (store) => store.load);
        const chats = await Effect.runPromise(load.pipe(Effect.provide(layer().pipe(
          Layer.provide(Sql.layer(process.argv[1])),
          Layer.provide([NodeFileSystem.layer, NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest]),
        ))));
        console.log(JSON.stringify(chats.map((c) => c.id)));
      `;
        const results = yield* Effect.forEach(
          [1, 2, 3],
          () =>
            Effect.promise(() =>
              promisify(execFile)(process.execPath, ['--input-type=module', '-e', source, file], {
                cwd: fileURLToPath(new URL('.', import.meta.url)),
                windowsHide: true,
              }),
            ),
          { concurrency: 'unbounded' },
        );
        expect(results.map(({ stdout }) => decodeStdout(stdout))).toEqual([
          ['legacy'],
          ['legacy'],
          ['legacy'],
        ]);
      }),
    // It starts three Node processes, which a loaded CI runner can take seconds to do.
    60_000,
  );

  it.effect(
    'the agent session migration keeps the Eve column so an older version can still read chats',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        // The database as the last version with Eve left it.
        const initial = path.join(path.dirname(file), 'initial');
        yield* fs.makeDirectory(initial);
        const [first] = (yield* fs.readDirectory(migrationsFolder)).sort();
        yield* fs.copy(path.join(migrationsFolder, first ?? ''), path.join(initial, first ?? ''));
        yield* startup(file, initial);
        const database = yield* connection(file);
        database.exec(
          `INSERT INTO chats (id, sort_index, title, status, revision, extras)
         VALUES ('chat', 0, 'Quest help', 'done', 1, '{}');
         INSERT INTO chat_instance_state (instance_id, chat_id, revision, history_revision, owner, eve_id)
         VALUES ('instance', 'chat', 1, 1, 'game', 'eve-session');`,
        );
        yield* startup(file);
        // The query an Eve version runs still works; its session ids are gone with its store.
        expect(
          database.prepare('SELECT chat_id, eve_id, agent_session FROM chat_instance_state').get(),
        ).toEqual({ chat_id: 'chat', eve_id: null, agent_session: null });
        const history = database
          .prepare(
            "SELECT name, strict FROM pragma_table_list WHERE name LIKE 'agent_%' ORDER BY name",
          )
          .all();
        expect(history).toEqual([
          { name: 'agent_entries', strict: 1 },
          { name: 'agent_sessions', strict: 1 },
        ]);
      }),
  );
});
