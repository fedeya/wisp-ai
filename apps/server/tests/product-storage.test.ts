import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { inspect as inspectError, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Effect, FileSystem, Layer, Option, Schema } from 'effect';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { savedRoutine } from '@wisp/protocol/routines';
import type { MemorySlot } from '@wisp/agent/contract/memory';
import * as Sql from '@wisp/db/sql-database';
import { ChatRepository, newChat } from '#/chat';
import * as Memory from '#/memory';
import * as ProductImport from '../src/migrations/product-json.ts';
import { PanelRepository } from '#/panels';
import { RoutineRepository } from '#/routines';
import { temporaryDatabase, withStorage } from './storage-fixture.ts';

/** The marker the product JSON import leaves in `metadata`. */
const decodeImportMarker = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ routineExtensions: Schema.Unknown })),
);

const decodeSavedRoutine = Schema.decodeUnknownSync(savedRoutine, rejectUnknownKeys);

const routine = decodeSavedRoutine({
  id: 'review',
  title: 'Review',
  instruction: 'Review spells',
  triggers: [{ kind: 'interval', seconds: 60 }],
  characterKey: 'mage',
  enabled: true,
  updatedAt: 1.5,
  nextAt: 100,
  pending: { event: 'level_up', values: { level: 20 }, at: 2 },
});
const panel = {
  id: 'goal',
  characterKey: 'mage',
  title: 'Goal',
  updatedAt: 2.5,
  ui: [{ id: 'card', kind: 'card' as const, title: 'Goal' }],
  references: {},
  bindings: [],
};
const run = {
  id: 'run-1',
  routineId: 'deleted-routine',
  characterKey: 'mage',
  title: 'Old routine',
  startedAt: 10.5,
  finishedAt: 11.5,
  event: 'interval',
  status: 'done',
  summary: 'Keep 🧙',
  extension: { nested: [1, false, null] },
};
const memory = {
  slot: 'character',
  owner: 'mage',
  entries: [
    { key: 'guide', text: 'Keep this plan 🧙', updatedAt: '2026-11-09', extension: { a: 1 } },
  ],
  extension: [false, null],
};
const sha256 = (contents: string) => createHash('sha256').update(contents).digest('hex');
const memoryName = sha256(JSON.stringify([memory.slot, memory.owner])) + '.json';

/** The legacy import and memory alone on a connection to `file`, so a failed import fails no store. */
const importer = (file: string) =>
  Layer.merge(ProductImport.layer, Memory.repositoryLayer).pipe(
    Layer.provide(Sql.layer(file)),
    Layer.provide([NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest]),
  );
/** Runs the legacy import on `file`, as starting Wisp does; answers whether it imported. */
const runImport = (file: string) =>
  ProductImport.ProductImport.useSync((products) => products.importedNow).pipe(
    Effect.provide(importer(file)),
  );

const readMemory = (owner = 'mage') =>
  Effect.flatMap(Memory.MemoryRepository, (repository) =>
    repository.read({ slot: 'character', owner }),
  );
const editMemory = (slot: MemorySlot, owner: string, key: string, text?: string) =>
  Effect.flatMap(Memory.MemoryRepository, (repository) =>
    repository.update(
      { slot, owner },
      text === undefined ? { operation: 'remove', key } : { operation: 'save', key, text },
    ),
  );

/** Writes the legacy routines, panels and memory next to `file`; answers each source. */
const legacy = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = path.dirname(file);
  yield* fs.makeDirectory(path.join(root, 'memory'));
  const sources = new Map([
    [
      'routines.json',
      JSON.stringify({ routines: [routine], runs: [run], extension: 'keep' }, null, 2),
    ],
    ['panels.json', JSON.stringify([panel], null, 2)],
    [path.join('memory', memoryName), JSON.stringify(memory, null, 2)],
  ]);
  for (const [name, content] of sources) {
    yield* fs.writeFileString(path.join(root, name), content);
  }
  return sources;
});

function inspect<T>(file: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return work(db);
  } finally {
    db.close();
  }
}
const count = (file: string, table: string) =>
  inspect(file, (db) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n));
const marker = (file: string) =>
  inspect(file, (db) =>
    db.prepare("SELECT value FROM metadata WHERE key='product-json-import-v1'").get(),
  );

// The migrations and the legacy import retry contention on the live clock.
layer(NodeServices.layer, { excludeTestServices: true })('legacy product storage', (it) => {
  it.effect(
    'imports all product data into the same database as chats, retaining exact sources, backups and extensions',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        const root = path.dirname(file);
        const sources = yield* legacy(file);
        const chat = {
          ...newChat('history', 'game'),
          messages: [{ role: 'user', text: 'Keep conversation' }],
        };
        yield* fs.writeFileString(path.join(root, 'chats.json'), JSON.stringify([chat]));
        yield* withStorage(
          file,
          Effect.gen(function* () {
            const loaded = yield* Effect.flatMap(ChatRepository, (chats) => chats.load);
            expect(loaded[0]?.messages).toEqual(chat.messages);
            const routines = yield* RoutineRepository;
            expect(yield* routines.list()).toEqual([routine]);
            expect(yield* routines.history()).toEqual([run]);
            expect(yield* Effect.flatMap(PanelRepository, (panels) => panels.all)).toEqual([panel]);
            expect(yield* readMemory()).toEqual(memory.entries);
          }),
        );
        for (const [name, original] of sources) {
          const originalFile = path.join(root, name);
          expect(yield* fs.readFileString(originalFile)).toBe(original);
          expect(
            yield* fs.readFileString(
              originalFile.replace(/\.json$/, `.pre-sqlite-${sha256(original)}.json`),
            ),
          ).toBe(original);
        }
        inspect(file, (db) => {
          expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
          expect(
            JSON.parse(String(db.prepare('SELECT extras FROM memory_scopes').get()?.extras)),
          ).toEqual({ extension: memory.extension });
          expect(
            decodeImportMarker(
              String(
                db.prepare("SELECT value FROM metadata WHERE key='product-json-import-v1'").get()
                  ?.value,
              ),
            ).routineExtensions,
          ).toEqual({ extension: 'keep' });
        });
      }),
  );

  it.effect('imports a panel with its saved keys in order, and the filled-in ones after', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* temporaryDatabase;
      const { references: _references, bindings: _bindings, ...bare } = panel;
      yield* fs.writeFileString(
        path.join(path.dirname(file), 'panels.json'),
        JSON.stringify([{ ...bare, extension: 'keep' }]),
      );
      yield* runImport(file);
      expect(inspect(file, (db) => db.prepare('SELECT content FROM panels').get()?.content)).toBe(
        JSON.stringify({ ui: panel.ui, extension: 'keep', bindings: [], references: {} }),
      );
    }),
  );

  for (const [invalid, reason] of [
    ['null', 'Expected array'],
    // Schema's message, where the JSON.parse in Effect.try read "An error occurred in Effect.try".
    ['{invalid', 'Expected a valid JSON string'],
    ['[{}]', 'Missing key at [0]["id"]'],
  ] as const) {
    it.effect(
      `invalid panels ${invalid} stop the whole import and retry succeeds after repair`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const file = yield* temporaryDatabase;
          const panels = path.join(path.dirname(file), 'panels.json');
          yield* legacy(file);
          yield* fs.writeFileString(panels, invalid);
          const failure = yield* Effect.flip(runImport(file));
          expect(failure._tag).toBe('ProductImportError');
          expect(failure.message).toBe(reason);
          expect(count(file, 'routines')).toBe(0);
          expect(marker(file)).toBeUndefined();
          expect(yield* fs.readFileString(panels)).toBe(invalid);
          yield* fs.writeFileString(panels, JSON.stringify([panel]));
          expect(yield* runImport(file)).toBe(true);
          // The next start finds the completion marker.
          expect(yield* runImport(file)).toBe(false);
          expect(yield* readMemory().pipe(Effect.provide(importer(file)))).toEqual(memory.entries);
        }),
    );
  }

  for (const domain of ['routines', 'runs', 'memory']) {
    it.effect(`duplicate ${domain} identities roll back all imported domains`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        const root = path.dirname(file);
        yield* legacy(file);
        if (domain === 'memory') {
          yield* fs.writeFileString(
            path.join(root, 'memory', memoryName),
            JSON.stringify({ ...memory, entries: [...memory.entries, ...memory.entries] }),
          );
        } else {
          yield* fs.writeFileString(
            path.join(root, 'routines.json'),
            JSON.stringify({
              routines: domain === 'routines' ? [routine, routine] : [routine],
              runs: domain === 'runs' ? [run, run] : [run],
            }),
          );
        }
        expect((yield* Effect.flip(runImport(file))).message).toContain('Duplicate');
        for (const table of [
          'routines',
          'routine_runs',
          'panels',
          'memory_entries',
          'memory_scopes',
        ]) {
          expect(count(file, table)).toBe(0);
        }
      }),
    );
  }

  it.effect(
    'memory ownership mismatches fail closed; a conflicting backup is never overwritten',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        const root = path.dirname(file);
        const sources = yield* legacy(file);
        yield* fs.writeFileString(
          path.join(root, 'memory', memoryName),
          JSON.stringify({ ...memory, owner: 'other' }),
        );
        expect((yield* Effect.flip(runImport(file))).message).toContain('identity');
        yield* fs.writeFileString(
          path.join(root, 'memory', memoryName),
          sources.get(path.join('memory', memoryName)) ?? '',
        );
        const backup = path.join(
          root,
          `routines.pre-sqlite-${sha256(sources.get('routines.json') ?? '')}.json`,
        );
        yield* fs.writeFileString(backup, 'unrelated backup');
        expect((yield* Effect.flip(runImport(file)))._tag).toBe('ProductImportError');
        expect(yield* fs.readFileString(backup)).toBe('unrelated backup');
      }),
  );

  it.effect('a failed memory insert rolls back the product import and leaves it retryable', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* legacy(file);
      yield* Effect.scoped(Sql.make(file));
      inspect(file, (db) =>
        db.exec(`
          CREATE TRIGGER reject_import BEFORE INSERT ON memory_entries
          BEGIN SELECT RAISE(ABORT, 'memory import rejected'); END
        `),
      );
      expect((yield* Effect.flip(runImport(file)))._tag).toBe('ProductImportError');
      for (const table of ['routines', 'routine_runs', 'panels', 'memory_scopes']) {
        expect(count(file, table)).toBe(0);
      }
      expect(marker(file)).toBeUndefined();
      inspect(file, (db) => db.exec('DROP TRIGGER reject_import'));
      yield* runImport(file);
      expect(yield* readMemory().pipe(Effect.provide(importer(file)))).toEqual(memory.entries);
    }),
  );

  it.effect(
    'deletions remain authoritative after restart even when legacy files are stale or invalid',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        const root = path.dirname(file);
        yield* legacy(file);
        yield* withStorage(
          file,
          Effect.gen(function* () {
            yield* Effect.flatMap(RoutineRepository, (routines) =>
              routines.mutate('mage', { operation: 'remove', id: routine.id }),
            );
            yield* Effect.flatMap(PanelRepository, (panels) =>
              panels.mutate('mage', { operation: 'remove', id: panel.id }),
            );
            yield* editMemory('character', 'mage', 'guide');
          }),
        );
        yield* fs.writeFileString(path.join(root, 'routines.json'), 'invalid stale JSON');
        yield* fs.writeFileString(path.join(root, 'memory', memoryName), 'invalid stale JSON');
        yield* withStorage(
          file,
          Effect.gen(function* () {
            const routines = yield* RoutineRepository;
            expect(yield* routines.list()).toEqual([]);
            expect(yield* routines.history()).toEqual([run]);
            expect(yield* Effect.flatMap(PanelRepository, (panels) => panels.all)).toEqual([]);
            expect(yield* readMemory()).toEqual([]);
          }),
        );
      }),
  );

  it.effect(
    'independent stores preserve concurrent edits and a routine can only be claimed once',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        // Each store has its own connection; the routine's pending event makes it due at once.
        const save = (characterKey: string) =>
          withStorage(
            file,
            Effect.flatMap(RoutineRepository, (routines) =>
              routines
                .mutate(characterKey, { operation: 'save', routine })
                .pipe(Effect.andThen(routines.claim('mage'))),
            ),
          );
        const claims = yield* Effect.all([save('mage'), save('warrior')], {
          concurrency: 'unbounded',
        });
        expect(claims.filter(Option.isSome)).toHaveLength(1);
        const savePanel = (characterKey: string) =>
          withStorage(
            file,
            Effect.flatMap(PanelRepository, (panels) =>
              panels.mutate(characterKey, { operation: 'save', panel }),
            ),
          );
        yield* Effect.all([savePanel('mage'), savePanel('warrior')], { concurrency: 'unbounded' });
        const editInOwnStore = (key: string, text: string) =>
          withStorage(file, editMemory('character', 'mage', key, text));
        yield* Effect.all([editInOwnStore('one', 'first'), editInOwnStore('two', 'second')], {
          concurrency: 'unbounded',
        });
        yield* withStorage(
          file,
          Effect.gen(function* () {
            expect(
              yield* Effect.flatMap(RoutineRepository, (routines) => routines.list()),
            ).toHaveLength(2);
            expect(yield* Effect.flatMap(PanelRepository, (panels) => panels.all)).toHaveLength(2);
            expect((yield* readMemory()).map((entry) => entry.key).sort()).toEqual(['one', 'two']);
          }),
        );
      }),
  );

  it.effect(
    "three processes import once and update memory without losing each other's entries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* temporaryDatabase;
        const root = path.dirname(file);
        const sources = yield* legacy(file);
        const source = `
        import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
        import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
        import * as NodePath from '@effect/platform-node/NodePath';
        import { Effect, Layer } from 'effect';
        import * as Sql from '@wisp/db/sql-database';
        import * as Memory from '@wisp/server/memory-repository';
        import * as ProductImport from '../src/migrations/product-json.ts';
        const [, file, key] = process.argv;
        const edit = Effect.gen(function* () {
          yield* ProductImport.ProductImport;
          const memory = yield* Memory.MemoryRepository;
          yield* memory.update(
            { slot: 'character', owner: 'mage' },
            { operation: 'save', key, text: 'Concurrent entry' },
          );
        });
        await Effect.runPromise(edit.pipe(Effect.provide(
          Layer.merge(Memory.layer, ProductImport.layer).pipe(
            Layer.provide(Sql.layer(file)),
            Layer.provide([NodeFileSystem.layer, NodePath.layer, NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest]),
          ),
        )));
      `;
        yield* Effect.forEach(
          ['one', 'two', 'three'],
          (key) =>
            Effect.promise(() =>
              promisify(execFile)(
                process.execPath,
                ['--input-type=module', '-e', source, file, key],
                { cwd: fileURLToPath(new URL('.', import.meta.url)), windowsHide: true },
              ),
            ),
          { concurrency: 'unbounded' },
        );
        expect(
          (yield* readMemory().pipe(Effect.provide(importer(file))))
            .map((entry) => entry.key)
            .sort(),
        ).toEqual(['guide', 'one', 'three', 'two']);
        expect(count(file, 'routine_runs')).toBe(1);
        for (const [name, original] of sources) {
          const backup = path.join(
            root,
            name.replace(/\.json$/, `.pre-sqlite-${sha256(original)}.json`),
          );
          expect(yield* fs.readFileString(backup)).toBe(original);
          const prefix = path.basename(name, '.json') + '.pre-sqlite-';
          expect(
            (yield* fs.readDirectory(path.dirname(backup))).filter((entry) =>
              entry.startsWith(prefix),
            ),
          ).toEqual([path.basename(backup)]);
        }
      }),
    // It starts three Node processes, which a loaded CI runner can take seconds to do.
    60_000,
  );

  it.effect('memory rolls back a deletion if reordering the remaining entries fails', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          yield* editMemory('character', 'mage', 'first', 'First note');
          const before = yield* editMemory('character', 'mage', 'second', 'Second note');
          inspect(file, (db) =>
            db.exec(`
              CREATE TRIGGER reject_reorder BEFORE UPDATE OF sort_index ON memory_entries
              BEGIN SELECT RAISE(ABORT, 'reorder rejected'); END
            `),
          );
          expect(yield* Effect.flip(editMemory('character', 'mage', 'first'))).toMatchObject({
            _tag: 'MemoryStorageError',
            operation: 'write',
          });
          expect(yield* readMemory()).toEqual(before);
          inspect(file, (db) => db.exec('DROP TRIGGER reject_reorder'));
          expect(yield* editMemory('character', 'mage', 'first')).toEqual(before.slice(1));
        }),
      );
    }),
  );

  it.effect(
    'a failed SQL mutation rolls back records and the next valid mutation still works',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        yield* withStorage(
          file,
          Effect.gen(function* () {
            const routines = yield* RoutineRepository;
            const saved = yield* routines.mutate('mage', { operation: 'save', routine });
            const nextAt = saved[0]?.nextAt;
            inspect(file, (db) =>
              db.exec(
                "CREATE TRIGGER reject_run BEFORE INSERT ON routine_runs BEGIN SELECT RAISE(ABORT, 'disk write rejected'); END",
              ),
            );
            const failed = yield* Effect.flip(routines.claim('mage'));
            expect(failed).toMatchObject({ _tag: 'RoutineStorageError', operation: 'write' });
            expect(inspectError(failed, { depth: 10 })).toContain('disk write rejected');
            expect(count(file, 'routine_runs')).toBe(0);
            expect(
              inspect(file, (db) => db.prepare('SELECT next_at FROM routines').get()?.next_at),
            ).toBe(nextAt);
            inspect(file, (db) => db.exec('DROP TRIGGER reject_run'));
            expect(Option.isSome(yield* routines.claim('mage'))).toBe(true);
          }),
        );
      }),
  );
});
