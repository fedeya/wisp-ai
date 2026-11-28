import { test, expect } from 'vitest';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { SqlDatabase, layer as sqlLayer } from '@wisp/db/sql-database';
import type { SqlOrm } from '@wisp/db/sql-database';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { savedRoutine } from '@wisp/protocol/routines';
import { databaseScope } from './database-fixture.ts';
import * as CharacterKeys from '../src/chat/character-keys.ts';
import { adoptCharacterKey } from '../src/chat/character-keys.ts';
import { importMemory } from '../src/memory/repo.ts';
import { readPanels, savePanels } from '../src/panels/panel-record.ts';
import { encodeRoutine, encodeRun } from '../src/routines/routine-record.ts';
import { chats, metadata, routineRuns, routines } from '@wisp/db/schema';
import { createCharacterAdoption } from '../src/chat/character-adoption.ts';
import { initialSession, SessionState } from '#/session';
import { sessionState } from './session-fixture.ts';
import { newChat } from '../src/chat/chat-lifecycle.ts';
import { PanelStore } from '../src/panels/panel-store.ts';

const decodeSavedRoutine = Schema.decodeUnknownSync(savedRoutine, rejectUnknownKeys);

const key = (...parts: string[]) => JSON.stringify(['WoW Forever', ...parts]);
const oldRealm = key('CAMWOW US2 Realm 2 PvP', 'Fedrath');
const noRealm = key('', 'Fedrath');
const someoneElse = key('CAMWOW US2 Realm 2 PvP', 'Mage');
const current = key('Player-1-00A');
const otherGuid = key('Player-1-00B');
const fedrath = {
  key: current,
  game: 'WoW Forever',
  realm: '',
  name: 'Fedrath',
  guid: 'Player-1-00A',
};

const routine = (id: string, characterKey: string) =>
  decodeSavedRoutine({
    id,
    title: id,
    instruction: 'Check',
    triggers: [{ kind: 'interval', seconds: 60 }],
    characterKey,
    enabled: true,
    updatedAt: 1,
    nextAt: 1,
  });
const panel = (id: string, characterKey: string, title = id) => ({
  id,
  characterKey,
  title,
  updatedAt: 1,
  ui: [{ id: 'card', kind: 'card' as const, title }],
  references: {},
  bindings: [],
});
const memory = (entryKey: string, text: string) => ({
  key: entryKey,
  text,
  updatedAt: '2026-11-01',
});

async function withDatabase(
  work: (
    database: ReturnType<ReturnType<typeof databaseScope>['open']>,
    openMemory: ReturnType<typeof databaseScope>['memory'],
    sql: SqlOrm,
    keys: ManagedRuntime.ManagedRuntime<CharacterKeys.CharacterKeys | SqlDatabase, unknown>,
  ) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wisp-character-keys-'));
  const scope = databaseScope();
  const database = scope.open(path.join(dir, 'wisp.sqlite'));
  const sql = ManagedRuntime.make(
    CharacterKeys.layer.pipe(Layer.provideMerge(sqlLayer(database.file))),
  );
  try {
    await database.initializeProducts();
    await work(database, scope.memory, (await sql.runPromise(SqlDatabase)).db, sql);
  } finally {
    await sql.dispose();
    await scope.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const names = (keys: ManagedRuntime.ManagedRuntime<CharacterKeys.CharacterKeys, unknown>) =>
  keys.runPromise(Effect.flatMap(CharacterKeys.CharacterKeys, (service) => service.names));

const adoptKey = (db: SqlOrm, character = fedrath) =>
  Effect.runPromise(db.$client.withTransaction(adoptCharacterKey(db, character.key, character)));

test('a character with a GUID adopts its pre-GUID keys and keeps GUID data on conflicts', async () => {
  await withDatabase(async (database, openMemory, sql) => {
    await database.transaction((db) => {
      db.insert(routines)
        .values(
          [
            routine('daily', oldRealm),
            routine('shared', noRealm),
            routine('shared', current),
            routine('mage', someoneElse),
            routine('alt', otherGuid),
          ].map(encodeRoutine),
        )
        .run();
      db.insert(routineRuns)
        .values(
          encodeRun(
            {
              id: 'run-1',
              characterKey: oldRealm,
              routineId: 'daily',
              title: 'daily',
              startedAt: 1,
              event: 'interval',
              status: 'done',
            },
            0,
          ),
        )
        .run();
      savePanels(db, [
        panel('goal', noRealm, 'Old goal'),
        panel('goal', current, 'Current goal'),
        panel('farm', oldRealm),
      ]);
      db.insert(chats)
        .values(
          [oldRealm, someoneElse].map((characterKey, sortIndex) => ({
            id: 'chat-' + sortIndex,
            sortIndex,
            title: 'Chat',
            status: 'done' as const,
            characterKey,
            revision: 0,
            extras: '{}',
          })),
        )
        .run();
    });
    await Effect.runPromise(
      sql.$client.withTransaction(
        Effect.gen(function* () {
          yield* importMemory(
            sql,
            { slot: 'character', owner: oldRealm },
            [memory('spec', 'Old spec'), memory('pet', 'Wolf')],
            '{}',
          );
          yield* importMemory(
            sql,
            { slot: 'character', owner: current },
            [memory('spec', 'Frost')],
            '{}',
          );
        }),
      ),
    );

    const repository = openMemory(database);
    expect(await repository.read('character', oldRealm)).toHaveLength(2);
    const merged = await adoptKey(sql);
    expect(merged.sort()).toEqual([oldRealm, noRealm].sort());

    const db = database.orm;
    expect(
      db
        .select({ key: routines.characterKey, id: routines.id })
        .from(routines)
        .all()
        .map((row) => [row.key, row.id])
        .sort(),
    ).toEqual(
      [
        [current, 'daily'],
        [current, 'shared'],
        [someoneElse, 'mage'],
        [otherGuid, 'alt'],
      ].sort(),
    );
    expect(db.select().from(routineRuns).get()?.characterKey).toBe(current);
    expect(
      readPanels(db)
        .map((p) => [p.characterKey, p.id, p.title, p.formerKey])
        .sort(),
    ).toEqual([
      [current, 'farm', 'farm', oldRealm],
      [current, 'goal', 'Current goal', undefined],
    ]);
    expect(
      (await repository.read('character', current)).map((m) => [m.key, m.text]).sort(),
    ).toEqual([
      ['pet', 'Wolf'],
      ['spec', 'Frost'],
    ]);
    expect(await repository.read('character', oldRealm)).toEqual([]);
    expect(
      db
        .select({ key: chats.characterKey })
        .from(chats)
        .all()
        .map((row) => row.key)
        .sort(),
    ).toEqual([current, someoneElse].sort());

    expect(await adoptKey(sql)).toEqual([]);
  });
});

test('a name saved on several realms stays put, since the empty realm cannot pick one', async () => {
  const pvp = key('Realm 2 PvP', 'Fedrath');
  const pve = key('Realm 1 PvE', 'Fedrath');
  await withDatabase(async (database, _openMemory, sql) => {
    await database.transaction((db) =>
      savePanels(db, [panel('a', pvp), panel('b', pve), panel('c', noRealm)]),
    );
    expect(await adoptKey(sql)).toEqual([noRealm]);
    expect(
      readPanels(database.orm)
        .map((p) => [p.id, p.characterKey])
        .sort(),
    ).toEqual([
      ['a', pvp],
      ['b', pve],
      ['c', current],
    ]);
  });
});

test('a failed memory move rolls back character adoption across domains', async () => {
  await withDatabase(async (database, openMemory, _sql, keys) => {
    await database.transaction((db) => savePanels(db, [panel('farm', oldRealm)]));
    const repository = openMemory(database);
    await repository.update('character', oldRealm, 'guide', 'Keep this note');
    database.connection.exec(`
      CREATE TRIGGER reject_adoption BEFORE DELETE ON memory_scopes
      BEGIN SELECT RAISE(ABORT, 'memory move rejected'); END
    `);
    const adopt = keys.runSync(
      createCharacterAdoption({ panelStore: { refresh: () => {} } }).pipe(
        Effect.provideService(SessionState, sessionState()),
      ),
    );
    await Effect.runPromise(adopt(fedrath));
    expect(await names(keys)).toEqual({});
    expect(readPanels(database.orm).map((entry) => entry.characterKey)).toEqual([oldRealm]);
    expect(await repository.read('character', current)).toEqual([]);
    expect(await repository.read('character', oldRealm)).toHaveLength(1);
    database.connection.exec('DROP TRIGGER reject_adoption');
    await Effect.runPromise(adopt(fedrath));
    expect(readPanels(database.orm).map((entry) => entry.characterKey)).toEqual([current]);
    expect(await repository.read('character', current)).toHaveLength(1);
  });
});

test('adoption saves the name, moves in-memory chats and runs once per character', async () => {
  await withDatabase(async (database, _openMemory, _sql, keys) => {
    await database.transaction((db) => savePanels(db, [panel('farm', oldRealm)]));
    const chat = { ...newChat('unsaved', 'addon'), characterKey: noRealm };
    const other = { ...newChat('other', 'addon'), characterKey: someoneElse };
    let refreshes = 0,
      changes = 0;
    // The chats are edited in place, then committed.
    const session = sessionState(initialSession([chat, other]), () => void changes++);
    const adopt = keys.runSync(
      createCharacterAdoption({
        panelStore: { refresh: () => void refreshes++ },
      }).pipe(Effect.provideService(SessionState, session)),
    );
    await Effect.runPromise(adopt({ ...fedrath, key: oldRealm, guid: undefined }));
    expect([refreshes, changes]).toEqual([0, 0]);
    await Effect.runPromise(adopt(fedrath));
    await Effect.runPromise(adopt(fedrath));
    expect([chat.characterKey, other.characterKey]).toEqual([current, someoneElse]);
    expect(readPanels(database.orm).map((p) => p.characterKey)).toEqual([current]);
    expect(await names(keys)).toEqual({
      [current]: { name: 'Fedrath', realm: '' },
    });
    expect([refreshes, changes]).toEqual([1, 1]);

    // A damaged name row is skipped instead of breaking every label.
    database.orm.insert(metadata).values({ key: 'character-name:broken', value: '{' }).run();
    expect(Object.keys(await names(keys))).toEqual([current]);

    // A rename keeps the key and only updates the saved name.
    await Effect.runPromise(adopt({ ...fedrath, name: 'Fedrath Vorn' }));
    expect((await names(keys))[current]).toEqual({
      name: 'Fedrath Vorn',
      realm: '',
    });
    expect([refreshes, changes]).toEqual([1, 2]);
  });
});

test('memory merged over quota can still be trimmed but not grown', async () => {
  await withDatabase(async (database, openMemory, sql) => {
    const entries = Array.from({ length: 42 }, (_, i) => memory('k' + i, 'note ' + i));
    await Effect.runPromise(
      sql.$client.withTransaction(
        importMemory(sql, { slot: 'character', owner: current }, entries, '{}'),
      ),
    );
    const store = openMemory(database);
    await expect(store.update('character', current, 'extra', 'more')).rejects.toThrow(
      'Memory is full',
    );
    await expect(store.update('character', current, 'k0', 'a much longer note 0')).rejects.toThrow(
      'Memory is full',
    );
    expect(await store.update('character', current, 'k1', 'n')).toHaveLength(42);
    expect(await store.update('character', current, 'k0')).toHaveLength(41);
  });
});

test('editing an adopted panel keeps the key it was moved from', async () => {
  await withDatabase(async (database, _openMemory, sql) => {
    await database.transaction((db) => savePanels(db, [panel('farm', oldRealm)]));
    await adoptKey(sql);
    const store = new PanelStore(database);
    await store.load();
    const [saved] = await store.mutate(current, {
      operation: 'save',
      panel: panel('farm', current, 'Renamed farm'),
    });
    expect([saved.title, saved.formerKey]).toEqual(['Renamed farm', oldRealm]);
    expect(readPanels(database.orm)[0].formerKey).toEqual(oldRealm);
  });
});

test('panels merged past the limit can be edited but not added to', async () => {
  await withDatabase(async (database) => {
    await database.transaction((db) =>
      savePanels(
        db,
        Array.from({ length: 13 }, (_, i) => panel('p' + i, current)),
      ),
    );
    const store = new PanelStore(database);
    await store.load();
    const edited = await store.mutate(current, {
      operation: 'save',
      panel: panel('p0', current, 'Edited'),
    });
    expect(edited.find((p) => p.id === 'p0')?.title).toBe('Edited');
    await expect(
      store.mutate(current, { operation: 'save', panel: panel('new', current) }),
    ).rejects.toThrow('Keep at most 12 panels per character');
  });
});
