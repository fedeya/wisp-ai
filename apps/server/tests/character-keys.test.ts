import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { SqlDatabase } from '@wisp/db/sql-database';
import { savedRoutine } from '@wisp/protocol/routines';
import { chats, metadata, routineRuns, routines } from '@wisp/db/schema';
import type { Panel } from '@wisp/agent/contract/panels';
import { CharacterKeys, adoptCharacterKey } from '../src/chat/character-keys.ts';
import { createCharacterAdoption } from '../src/chat/character-adoption.ts';
import { newChat } from '../src/chat/chat-lifecycle.ts';
import { importMemory, MemoryRepository } from '#/memory';
import { PanelRepository } from '#/panels';
import { encodeRoutine, encodeRun } from '#/routines';
import { initialSession, SessionState } from '#/session';
import { currentChat, sessionState } from './session-fixture.ts';
import { savedPanels, seedPanels, temporaryDatabase, withStorage } from './storage-fixture.ts';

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
const panel = (id: string, characterKey: string, title = id): Panel => ({
  id,
  characterKey,
  title,
  updatedAt: 1,
  ui: [{ id: 'card', kind: 'card', title }],
  references: {},
  bindings: [],
});
const memory = (entryKey: string, text: string) => ({
  key: entryKey,
  text,
  updatedAt: '2026-11-01',
});

/** Moves the character's pre-GUID data to its GUID key, in a transaction. */
const adoptKey = (character = fedrath) =>
  Effect.flatMap(SqlDatabase, ({ db }) =>
    db.$client.withTransaction(adoptCharacterKey(db, character.key, character)),
  );

const names = Effect.flatMap(CharacterKeys, (keys) => keys.names);
const readMemory = (owner: string) =>
  Effect.flatMap(MemoryRepository, (memory) => memory.read({ slot: 'character', owner }));
const editMemory = (owner: string, entryKey: string, text?: string) =>
  Effect.flatMap(MemoryRepository, (memory) =>
    memory.update(
      { slot: 'character', owner },
      text === undefined
        ? { operation: 'remove', key: entryKey }
        : { operation: 'save', key: entryKey, text },
    ),
  );
const exec = (statement: string) =>
  Effect.flatMap(SqlDatabase, ({ db }) => db.$client.unsafe(statement));

layer(NodeServices.layer)('character keys', (it) => {
  it.effect(
    'a character with a GUID adopts its pre-GUID keys and keeps GUID data on conflicts',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        yield* withStorage(
          file,
          Effect.gen(function* () {
            const { db } = yield* SqlDatabase;
            yield* db
              .insert(routines)
              .values(
                [
                  routine('daily', oldRealm),
                  routine('shared', noRealm),
                  routine('shared', current),
                  routine('mage', someoneElse),
                  routine('alt', otherGuid),
                ].map(encodeRoutine),
              );
            yield* db.insert(routineRuns).values(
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
            );
            yield* seedPanels([
              panel('goal', noRealm, 'Old goal'),
              panel('goal', current, 'Current goal'),
              panel('farm', oldRealm),
            ]);
            yield* db.insert(chats).values(
              [oldRealm, someoneElse].map((characterKey, sortIndex) => ({
                id: 'chat-' + sortIndex,
                sortIndex,
                title: 'Chat',
                status: 'done' as const,
                characterKey,
                revision: 0,
                extras: '{}',
              })),
            );
            yield* db.$client.withTransaction(
              Effect.gen(function* () {
                yield* importMemory(
                  db,
                  { slot: 'character', owner: oldRealm },
                  [memory('spec', 'Old spec'), memory('pet', 'Wolf')],
                  '{}',
                );
                yield* importMemory(
                  db,
                  { slot: 'character', owner: current },
                  [memory('spec', 'Frost')],
                  '{}',
                );
              }),
            );

            expect(yield* readMemory(oldRealm)).toHaveLength(2);
            const merged = yield* adoptKey();
            expect(merged.sort()).toEqual([oldRealm, noRealm].sort());

            expect(
              (yield* db.select({ key: routines.characterKey, id: routines.id }).from(routines))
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
            expect((yield* db.select().from(routineRuns).get())?.characterKey).toBe(current);
            expect(
              (yield* savedPanels).map((p) => [p.characterKey, p.id, p.title, p.formerKey]).sort(),
            ).toEqual([
              [current, 'farm', 'farm', oldRealm],
              [current, 'goal', 'Current goal', undefined],
            ]);
            expect((yield* readMemory(current)).map((m) => [m.key, m.text]).sort()).toEqual([
              ['pet', 'Wolf'],
              ['spec', 'Frost'],
            ]);
            expect(yield* readMemory(oldRealm)).toEqual([]);
            expect(
              (yield* db.select({ key: chats.characterKey }).from(chats))
                .map((row) => row.key)
                .sort(),
            ).toEqual([current, someoneElse].sort());

            expect(yield* adoptKey()).toEqual([]);
          }),
        );
      }),
  );

  it.effect('a name saved on several realms stays put, since the empty realm cannot pick one', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const pvp = key('Realm 2 PvP', 'Fedrath');
      const pve = key('Realm 1 PvE', 'Fedrath');
      yield* withStorage(
        file,
        Effect.gen(function* () {
          yield* seedPanels([panel('a', pvp), panel('b', pve), panel('c', noRealm)]);
          expect(yield* adoptKey()).toEqual([noRealm]);
          expect((yield* savedPanels).map((p) => [p.id, p.characterKey]).sort()).toEqual([
            ['a', pvp],
            ['b', pve],
            ['c', current],
          ]);
        }),
      );
    }),
  );

  it.effect('a failed memory move rolls back character adoption across domains', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          yield* seedPanels([panel('farm', oldRealm)]);
          yield* editMemory(oldRealm, 'guide', 'Keep this note');
          yield* exec(`
            CREATE TRIGGER reject_adoption BEFORE DELETE ON memory_scopes
            BEGIN SELECT RAISE(ABORT, 'memory move rejected'); END
          `);
          const adopt = yield* createCharacterAdoption().pipe(
            Effect.provideService(SessionState, sessionState()),
          );
          yield* adopt(fedrath);
          expect(yield* names).toEqual({});
          expect((yield* savedPanels).map((entry) => entry.characterKey)).toEqual([oldRealm]);
          expect(yield* readMemory(current)).toEqual([]);
          expect(yield* readMemory(oldRealm)).toHaveLength(1);
          yield* exec('DROP TRIGGER reject_adoption');
          yield* adopt(fedrath);
          expect((yield* savedPanels).map((entry) => entry.characterKey)).toEqual([current]);
          expect(yield* readMemory(current)).toHaveLength(1);
        }),
      );
    }),
  );

  it.effect('adoption saves the name, moves in-memory chats and runs once per character', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const { db } = yield* SqlDatabase;
          yield* seedPanels([panel('farm', oldRealm)]);
          const chat = { ...newChat('unsaved', 'addon'), characterKey: noRealm };
          const other = { ...newChat('other', 'addon'), characterKey: someoneElse };
          const panels = yield* PanelRepository;
          let changes = 0;
          // The chats are replaced, then committed.
          const session = sessionState(initialSession([chat, other]), () => void changes++);
          const adopt = yield* createCharacterAdoption().pipe(
            Effect.provideService(SessionState, session),
          );
          yield* adopt({ ...fedrath, key: oldRealm, guid: undefined });
          expect(changes).toBe(0);
          yield* adopt(fedrath);
          yield* adopt(fedrath);
          expect([chat.id, other.id].map((id) => currentChat(session, id)?.characterKey)).toEqual([
            current,
            someoneElse,
          ]);
          expect((yield* savedPanels).map((p) => p.characterKey)).toEqual([current]);
          // The repository reads the moved panels without being told.
          expect((yield* panels.list(current)).map((p) => p.id)).toEqual(['farm']);
          expect(yield* panels.list(oldRealm)).toEqual([]);
          expect(yield* names).toEqual({ [current]: { name: 'Fedrath', realm: '' } });
          expect(changes).toBe(1);

          // A damaged name row is skipped instead of breaking every label.
          yield* db.insert(metadata).values({ key: 'character-name:broken', value: '{' });
          expect(Object.keys(yield* names)).toEqual([current]);

          // A rename keeps the key and only updates the saved name.
          yield* adopt({ ...fedrath, name: 'Fedrath Vorn' });
          expect((yield* names)[current]).toEqual({ name: 'Fedrath Vorn', realm: '' });
          expect(changes).toBe(2);
        }),
      );
    }),
  );

  it.effect('memory merged over quota can still be trimmed but not grown', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const { db } = yield* SqlDatabase;
          const entries = Array.from({ length: 42 }, (_, i) => memory('k' + i, 'note ' + i));
          yield* db.$client.withTransaction(
            importMemory(db, { slot: 'character', owner: current }, entries, '{}'),
          );
          for (const grown of [
            editMemory(current, 'extra', 'more'),
            editMemory(current, 'k0', 'a much longer note 0'),
          ]) {
            expect((yield* Effect.flip(grown)).message).toContain('Memory is full');
          }
          expect(yield* editMemory(current, 'k1', 'n')).toHaveLength(42);
          expect(yield* editMemory(current, 'k0')).toHaveLength(41);
        }),
      );
    }),
  );

  it.effect('editing an adopted panel keeps the key it was moved from', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          yield* seedPanels([panel('farm', oldRealm)]);
          yield* adoptKey();
        }),
      );
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const panels = yield* PanelRepository;
          const [saved] = yield* panels.mutate(current, {
            operation: 'save',
            panel: panel('farm', current, 'Renamed farm'),
          });
          expect([saved?.title, saved?.formerKey]).toEqual(['Renamed farm', oldRealm]);
          expect((yield* savedPanels)[0]?.formerKey).toEqual(oldRealm);
        }),
      );
    }),
  );

  it.effect('panels merged past the limit can be edited but not added to', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        seedPanels(Array.from({ length: 13 }, (_, i) => panel('p' + i, current))),
      );
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const panels = yield* PanelRepository;
          const edited = yield* panels.mutate(current, {
            operation: 'save',
            panel: panel('p0', current, 'Edited'),
          });
          expect(edited.find((p) => p.id === 'p0')?.title).toBe('Edited');
          const rejected = yield* Effect.flip(
            panels.mutate(current, { operation: 'save', panel: panel('new', current) }),
          );
          expect(rejected.message).toBe('Keep at most 12 panels per character');
        }),
      );
    }),
  );
});
