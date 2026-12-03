import * as NodeServices from '@effect/platform-node/NodeServices';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Option, Ref, Schema, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { panelContent } from '@wisp/agent/contract/panels';
import { routineDefinition } from '@wisp/protocol/routines';
import { SqlDatabase } from '@wisp/db/sql-database';
import { MemoryRepository } from '#/memory';
import { PanelRepository } from '#/panels';
import { RoutineRepository } from '#/routines';
import { serverLogging } from '#/platform/logger';
import { logged } from './logged.ts';
import { temporaryDatabase, withStorage } from './storage-fixture.ts';

const decodeDefinition = Schema.decodeUnknownSync(routineDefinition);
const decodePanel = Schema.decodeUnknownSync(panelContent);

const definition = (id: string) =>
  decodeDefinition({
    id,
    title: id,
    instruction: 'Review current state.',
    triggers: [
      { kind: 'interval', seconds: 60 },
      { kind: 'event', event: 'level_up' },
    ],
    cooldownSeconds: 60,
  });
const panel = (id: string) =>
  decodePanel({ id, title: id, ui: [{ id: 'card', kind: 'card', title: id }] });

/** A panel of ten text components, each holding `text`. */
const content = (text: string) => ({
  id: 'big',
  title: 'Big',
  ui: Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, kind: 'text', text })),
});

/** Runs `sql` on the connection the repositories share, as another writer would. */
const exec = (sql: string) =>
  Effect.flatMap(SqlDatabase, ({ db }) => db.$client.unsafe(sql)).pipe(Effect.asVoid);
const select = (sql: string) =>
  Effect.flatMap(SqlDatabase, ({ db }) =>
    db.$client.unsafe<{ readonly [column: string]: string | number | null }>(sql),
  );

// A routine whose content lost its instruction and triggers, due before any other.
const damagedRoutine = `
  INSERT INTO routines(id, character_key, sort_index, title, enabled, next_at, updated_at, content)
  VALUES ('broken', 'mage', -1, 'Broken', 1, 0, 0, '{"cooldownSeconds":60,"once":false}')`;
// A run whose status is fine for SQLite but whose character is empty.
const damagedRun = `
  INSERT INTO routine_runs(id, character_key, routine_id, sort_index, title, started_at, event, status, extras)
  VALUES ('run-broken', '', 'broken', -1, 'Broken', 0, 'interval', 'done', '{}')`;
// A panel whose content lost its components.
const damagedPanel = `
  INSERT INTO panels(character_key, id, sort_index, title, updated_at, content)
  VALUES ('mage', 'broken', -1, 'Broken', 0, '{"references":{},"bindings":[]}')`;
// A memory entry whose text is empty, which a save does not accept.
const damagedMemory = `
  INSERT INTO memory_entries(slot, owner, key, sort_index, text, updated_at, extras)
  VALUES ('character', 'mage', 'broken', -1, '', '2026-01-01T00:00:00.000Z', '{}')`;

/** The keys of memory entries, in order. */
const keys = (entries: readonly { readonly key: string }[]) => entries.map((entry) => entry.key);

const corrupt = Effect.map(logged('storage.corrupt_record'), (logs) =>
  logs.map((log) => [log.table, log.key]),
);

describe('damaged saved rows', () => {
  it.effect('a damaged routine is left out of reads and kept, and only removing changes it', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const routines = yield* RoutineRepository;
          yield* TestClock.setTime(1_000_000);
          yield* routines.mutate('mage', { operation: 'save', routine: definition('review') });
          yield* exec(damagedRoutine);

          expect((yield* routines.list('mage')).map((r) => r.id)).toEqual(['review']);
          expect((yield* routines.list()).map((r) => r.id)).toEqual(['review']);
          expect(yield* corrupt).toContainEqual(['routines', 'mage/broken']);

          // A change that needs the routine fails and leaves the row as it was.
          for (const input of [
            { operation: 'pause', id: 'broken' },
            { operation: 'resume', id: 'broken' },
            { operation: 'save', routine: definition('broken') },
          ] as const) {
            const error = yield* Effect.flip(routines.mutate('mage', input));
            expect(error._tag).toBe('CorruptRecord');
          }
          const kept = `SELECT content FROM routines WHERE id='broken'`;
          expect(yield* select(kept)).toEqual([{ content: '{"cooldownSeconds":60,"once":false}' }]);

          // The damaged routine is due first; the claim takes the next one.
          yield* routines.observe('mage', { event: 'level_up', values: { level: 2 } });
          const claimed = yield* routines.claim('mage');
          expect(Option.map(claimed, (c) => [c.routine.id, c.event.event])).toEqual(
            Option.some(['review', 'level_up']),
          );
          if (Option.isSome(claimed)) {
            yield* routines.finish(claimed.value.run.id, 'done', 'Done');
          }
          expect(yield* select(kept)).toEqual([{ content: '{"cooldownSeconds":60,"once":false}' }]);

          yield* routines.mutate('mage', { operation: 'remove', id: 'broken' });
          expect(yield* select(kept)).toEqual([]);
        }),
      );
    }).pipe(Effect.provide([NodeServices.layer, serverLogging])),
  );

  it.effect('observe announces only the valid routines it marked pending', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const routines = yield* RoutineRepository;
          yield* exec(damagedRoutine);
          const heard = yield* Ref.make(0);
          yield* routines.changes.pipe(
            Stream.runForEach(() => Ref.update(heard, (n) => n + 1)),
            Effect.forkScoped({ startImmediately: true }),
          );
          const count = Effect.yieldNow.pipe(
            Effect.repeat({ times: 3 }),
            Effect.andThen(Ref.get(heard)),
          );
          // Only the damaged routine would match: nothing is written or announced.
          yield* routines.observe('mage', { event: 'level_up', values: { level: 2 } });
          expect(yield* count).toBe(0);
          yield* routines.mutate('mage', { operation: 'save', routine: definition('review') });
          expect(yield* count).toBe(1);
          // The valid routine is marked and announced; the damaged one stays as it was.
          yield* routines.observe('mage', { event: 'level_up', values: { level: 3 } });
          expect(yield* count).toBe(2);
          expect(yield* select(`SELECT content FROM routines WHERE id='broken'`)).toEqual([
            { content: '{"cooldownSeconds":60,"once":false}' },
          ]);
        }).pipe(Effect.scoped),
      );
    }).pipe(Effect.provide([NodeServices.layer, serverLogging])),
  );

  it.effect('a damaged run is left out of the history and reads as missing', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const routines = yield* RoutineRepository;
          yield* routines.mutate('mage', { operation: 'save', routine: definition('review') });
          yield* TestClock.adjust('2 minutes');
          const claimed = yield* routines.claim('mage');
          expect(Option.isSome(claimed)).toBe(true);
          yield* exec(damagedRun);
          expect((yield* routines.history()).map((run) => run.routineId)).toEqual(['review']);
          expect(yield* routines.getRun('run-broken')).toEqual(Option.none());
          expect(yield* corrupt).toContainEqual(['routine_runs', 'run-broken']);
        }),
      );
      // The next start reads the same.
      yield* withStorage(
        file,
        Effect.flatMap(RoutineRepository, (routines) =>
          Effect.map(routines.history(), (runs) => expect(runs).toHaveLength(1)),
        ),
      );
    }).pipe(Effect.provide([NodeServices.layer, serverLogging])),
  );

  it.effect('a damaged panel is left out of reads and kept by other changes', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const panels = yield* PanelRepository;
          yield* panels.mutate('mage', { operation: 'save', panel: panel('goal') });
          yield* exec(damagedPanel);

          expect((yield* panels.list('mage')).map((p) => p.id)).toEqual(['goal']);
          expect((yield* panels.all).map((p) => p.id)).toEqual(['goal']);
          expect(yield* corrupt).toContainEqual(['panels', 'mage/broken']);

          // Saving and removing other panels keeps the damaged row.
          yield* panels.mutate('mage', { operation: 'save', panel: panel('farm') });
          yield* panels.mutate('mage', { operation: 'remove', id: 'goal' });
          const kept = `SELECT content FROM panels WHERE id='broken'`;
          expect(yield* select(kept)).toEqual([{ content: '{"references":{},"bindings":[]}' }]);
          expect((yield* panels.list('mage')).map((p) => p.id)).toEqual(['farm']);

          // Saving over it fails; removing it works.
          const error = yield* Effect.flip(
            panels.mutate('mage', { operation: 'save', panel: panel('broken') }),
          );
          expect(error._tag).toBe('CorruptRecord');
          expect(yield* select(kept)).toHaveLength(1);
          yield* panels.mutate('mage', { operation: 'remove', id: 'broken' });
          expect(yield* select(kept)).toEqual([]);
        }),
      );
    }).pipe(Effect.provide([NodeServices.layer, serverLogging])),
  );

  it.effect('a damaged memory entry is left out of reads and kept by other changes', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const memory = yield* MemoryRepository;
          const scope = { slot: 'character', owner: 'mage' } as const;
          yield* memory.update(scope, { operation: 'save', key: 'goal', text: 'Explore' });
          yield* exec(damagedMemory);

          expect(keys(yield* memory.read(scope))).toEqual(['goal']);
          expect(yield* corrupt).toContainEqual(['memory_entries', 'character/mage/broken']);

          // Saving and removing other entries keeps the damaged row.
          yield* memory.update(scope, { operation: 'save', key: 'pace', text: 'Slow' });
          expect(keys(yield* memory.update(scope, { operation: 'remove', key: 'goal' }))).toEqual([
            'pace',
          ]);
          const kept = `SELECT text FROM memory_entries WHERE key='broken'`;
          expect(yield* select(kept)).toEqual([{ text: '' }]);

          // Saving over it fails; removing it works.
          const error = yield* Effect.flip(
            memory.update(scope, { operation: 'save', key: 'broken', text: 'Fixed' }),
          );
          expect(error._tag).toBe('CorruptRecord');
          expect(yield* select(kept)).toEqual([{ text: '' }]);
          yield* memory.update(scope, { operation: 'remove', key: 'broken' });
          expect(yield* select(kept)).toEqual([]);
          expect(keys(yield* memory.read(scope))).toEqual(['pace']);
        }),
      );
    }).pipe(Effect.provide([NodeServices.layer, serverLogging])),
  );

  it.effect('a panel saved just under the size limit reads back', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const panels = yield* PanelRepository;
          // The limit counts the panel's content; the stored character and time are not part of it.
          let text = 'x'.repeat(2700);
          while (
            JSON.stringify({ ...content(text), references: {}, bindings: [] }).length < 27_990
          ) {
            text += 'x';
          }
          yield* panels.mutate('mage', { operation: 'save', panel: decodePanel(content(text)) });
          expect((yield* panels.list('mage')).map((p) => p.id)).toEqual(['big']);
          expect(yield* corrupt).toEqual([]);
        }),
      );
    }).pipe(Effect.provide([NodeServices.layer, serverLogging])),
  );

  it.effect('rows written by Wisp keep decoding, extra fields included', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const routines = yield* RoutineRepository;
          const panels = yield* PanelRepository;
          yield* routines.mutate('mage', { operation: 'save', routine: definition('review') });
          yield* panels.mutate('mage', { operation: 'save', panel: panel('goal') });
          // A newer Wisp saved a field this one does not know.
          yield* exec(
            `UPDATE routines SET content = json_set(content, '$.future', 'kept') WHERE id='review'`,
          );
          yield* routines.mutate('mage', { operation: 'pause', id: 'review' });
          expect(
            yield* select(`SELECT json_extract(content, '$.future') AS future FROM routines`),
          ).toEqual([{ future: 'kept' }]);
          expect(yield* corrupt).toEqual([]);
          expect((yield* panels.list('mage')).map((p) => p.id)).toEqual(['goal']);
        }),
      );
    }).pipe(Effect.provide([NodeServices.layer, serverLogging])),
  );
});
