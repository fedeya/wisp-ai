import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, it, layer } from '@effect/vitest';
import path from 'node:path';
import { Effect, Exit, FileSystem, Option, Ref, Schema, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import {
  routineDefinition,
  routineInput,
  matchesRoutineEvent,
  savedRoutine,
} from '@wisp/protocol/routines';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { RoutineRepository } from '#/routines';
import { storage, temporaryDatabase } from './storage-fixture.ts';

const decodeDefinition = Schema.decodeUnknownSync(routineDefinition);
const decodeSavedRoutine = Schema.decodeUnknownSync(savedRoutine, rejectUnknownKeys);
const accepts = (schema: Schema.Codec<unknown, unknown>, input: unknown) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema, rejectUnknownKeys)(input));

const definition = () =>
  decodeDefinition({
    id: 'mage',
    title: 'Mage review',
    instruction: 'Read current spells and advise only if useful.',
    triggers: [
      {
        kind: 'event',
        event: 'level_up',
        filters: [{ field: 'level', op: 'multiple_of', value: 2 }],
      },
    ],
    cooldownSeconds: 60,
  });

/** Runs `work` on the repository opened on `file`, and closes it after, like a restart. */
const open = <A, E>(
  file: string,
  work: (routines: RoutineRepository['Service']) => Effect.Effect<A, E>,
) => Effect.flatMap(RoutineRepository, work).pipe(Effect.provide(storage(file)));

/** The routine claimed at `now`, which the test expects to exist. */
const claimAt = (routines: RoutineRepository['Service'], now: number, characterKey = 'mage') =>
  TestClock.setTime(now).pipe(
    Effect.andThen(routines.claim(characterKey)),
    Effect.flatMap(Effect.fromOption),
  );

/** Whether a routine is due at `now`, claiming it if it is. */
const claimsAt = (routines: RoutineRepository['Service'], now: number) =>
  TestClock.setTime(now).pipe(Effect.andThen(routines.claim('mage')), Effect.map(Option.isSome));

it('event definitions reject invented capabilities, invalid operators and executable extras', () => {
  const d = definition();
  const [trigger] = d.triggers;
  if (!trigger) throw new Error('The definition has a trigger');
  expect(matchesRoutineEvent(trigger, { event: 'level_up', values: { level: 24 } })).toBe(true);
  expect(matchesRoutineEvent(trigger, { event: 'level_up', values: { level: 25 } })).toBe(false);
  expect(matchesRoutineEvent(trigger, { event: 'level_up', values: {} })).toBe(false);
  for (const triggers of [
    [{ kind: 'event', event: 'invented' }],
    [{ kind: 'event', event: 'level_up', filters: [{ field: 'gold', op: 'eq', value: 1 }] }],
    [{ kind: 'event', event: 'level_up', filters: [{ field: 'level', op: 'contains', value: 2 }] }],
    [
      {
        kind: 'event',
        event: 'level_up',
        filters: [{ field: 'level', op: 'multiple_of', value: 0 }],
      },
    ],
    [{ kind: 'interval', seconds: 1 }],
  ]) {
    expect(accepts(routineDefinition, { ...d, triggers })).toBe(false);
  }
  expect(accepts(routineInput, { operation: 'save', routine: { ...d, script: 'run()' } })).toBe(
    false,
  );
});

layer(NodeServices.layer)('RoutineRepository', (it) => {
  // Each one used to be followed by the snapshot publisher's invalidate.
  it.effect(
    'announces each routine mutate changes or an event leaves pending, and not reads, refusals or runs',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        yield* open(file, (routines) =>
          Effect.gen(function* () {
            const heard = yield* Ref.make(0);
            yield* routines.changes.pipe(
              Stream.runForEach(() => Ref.update(heard, (count) => count + 1)),
              Effect.forkScoped({ startImmediately: true }),
            );
            const count = Effect.yieldNow.pipe(
              Effect.repeat({ times: 3 }),
              Effect.andThen(Ref.get(heard)),
            );
            yield* TestClock.setTime(1_000_000);
            yield* routines.mutate('mage', { operation: 'save', routine: definition() });
            expect(yield* count).toBe(1);
            for (const operation of ['list', 'catalog'] as const) {
              yield* routines.mutate('mage', { operation });
            }
            yield* routines.mutate('mage', { operation: 'get', id: 'mage' });
            yield* Effect.flip(routines.mutate('mage', { operation: 'pause', id: 'missing' }));
            expect(yield* count).toBe(1);
            // An event no routine waits for changes nothing; one that leaves a routine pending does.
            yield* routines.observe('mage', { event: 'bags_changed', values: {} });
            yield* routines.observe('other', { event: 'level_up', values: { level: 24 } });
            expect(yield* count).toBe(1);
            yield* routines.observe('mage', { event: 'level_up', values: { level: 24 } });
            expect(yield* count).toBe(2);
            // The scheduler's writes change the runs, which the chats they open announce.
            const claimed = yield* claimAt(routines, 1_000_000);
            yield* routines.finish(claimed.run.id, 'no_tip', 'Nothing to say');
            expect(yield* count).toBe(2);
            for (const operation of ['pause', 'resume', 'remove'] as const) {
              yield* routines.mutate('mage', { operation, id: 'mage' });
            }
            expect(yield* count).toBe(5);
          }).pipe(Effect.scoped),
        );
      }),
  );

  it.effect(
    'pending events survive restart, coalesce, respect cooldown and stay character scoped',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const start = 1000000;
        yield* open(file, (routines) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(start);
            yield* routines.mutate(
              'mage',
              { operation: 'save', routine: definition() },
              'creation-chat',
            );
            yield* routines.observe('other', { event: 'level_up', values: { level: 24 } });
            expect(yield* claimsAt(routines, start)).toBe(false);
            yield* routines.observe('mage', { event: 'level_up', values: { level: 24 } });
            yield* TestClock.setTime(start + 1);
            yield* routines.observe('mage', { event: 'level_up', values: { level: 26 } });
          }),
        );
        yield* open(file, (routines) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(start + 2);
            const claims = yield* Effect.all([routines.claim('mage'), routines.claim('mage')], {
              concurrency: 'unbounded',
            });
            const claimed = claims.filter(Option.isSome).map((claim) => claim.value);
            expect(claimed).toHaveLength(1);
            const [first] = claimed;
            if (!first) throw new Error('One claim succeeded');
            expect(first.event.values.level).toBe(26);
            expect(first.routine.sourceChatId).toBe('creation-chat');
            yield* TestClock.setTime(start + 3);
            yield* routines.finish(first.run.id, 'done', 'Train the verified spell.');
            yield* TestClock.setTime(start + 4);
            yield* routines.observe('mage', { event: 'level_up', values: { level: 28 } });
            expect(yield* claimsAt(routines, start + 1000)).toBe(false);
            const second = yield* claimAt(routines, start + 60002);
            expect(second.run.id).not.toBe(first.run.id);
            expect(second.previous).toEqual(['Train the verified spell.']);
          }),
        );
        yield* open(file, (routines) =>
          Effect.gen(function* () {
            expect((yield* routines.history()).at(-1)?.status).toBe('interrupted');
            expect(yield* claimsAt(routines, start + 200000)).toBe(false);
          }),
        );
      }),
  );

  for (const { name, starts, order } of [
    { name: 'never-started first', starts: [0, undefined, undefined], order: ['b', 'c', 'a'] },
    { name: 'least recently started', starts: [900000, 700000, 800000], order: ['b', 'c', 'a'] },
    { name: 'stable started ties', starts: [900000, 900000, 900000], order: ['a', 'b', 'c'] },
  ]) {
    it.effect(`claims use ${name} without changing eligibility or saved order`, () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const fs = yield* FileSystem.FileSystem;
        const now = 1000000;
        const base = {
          ...definition(),
          characterKey: 'mage',
          enabled: true,
          updatedAt: 100000,
          nextAt: 200000,
        };
        const seededRoutines = [
          { ...base, id: 'paused', enabled: false },
          { ...base, id: 'other', characterKey: 'other' },
          { ...base, id: 'not-due', nextAt: now + 1 },
          { ...base, id: 'cooldown', lastStartedAt: now - 1000 },
          ...['a', 'b', 'c'].map((id, index) => ({ ...base, id, lastStartedAt: starts[index] })),
        ].map((routine) => decodeSavedRoutine(routine));
        const savedOrder = seededRoutines.map((routine) => routine.id);
        yield* fs.writeFileString(
          path.join(path.dirname(file), 'routines.json'),
          JSON.stringify({ routines: seededRoutines, runs: [] }),
        );
        yield* open(file, (routines) =>
          Effect.gen(function* () {
            for (const id of order) {
              const claimed = yield* claimAt(routines, now);
              expect(claimed.routine.id).toBe(id);
              yield* routines.finish(claimed.run.id, 'no_tip', '');
            }
            expect(yield* claimsAt(routines, now)).toBe(false);
            expect((yield* routines.list()).map((routine) => routine.id)).toEqual(savedOrder);
          }),
        );
        yield* open(file, (routines) =>
          Effect.gen(function* () {
            expect((yield* routines.list()).map((routine) => routine.id)).toEqual(savedOrder);
          }),
        );
      }),
    );
  }

  it.effect(
    'pause clears pending work; intervals coalesce offline time; once waits for a useful result',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const start = 1000000;
        const routine = {
          ...definition(),
          triggers: [{ kind: 'interval' as const, seconds: 60 }],
          once: true,
        };
        yield* open(file, (routines) =>
          Effect.gen(function* () {
            const enabled = Effect.map(routines.list('mage'), ([saved]) => saved?.enabled);
            yield* TestClock.setTime(start);
            yield* routines.mutate('mage', { operation: 'save', routine });
            expect(yield* claimsAt(routines, start + 59000)).toBe(false);
            yield* TestClock.setTime(start);
            yield* routines.mutate('mage', { operation: 'pause', id: routine.id });
            expect(yield* claimsAt(routines, start + 500000)).toBe(false);
            yield* routines.mutate('mage', { operation: 'resume', id: routine.id });
            expect(yield* claimsAt(routines, start + 500000)).toBe(false);
            const silent = yield* claimAt(routines, start + 900000);
            yield* TestClock.setTime(start + 900001);
            yield* routines.finish(silent.run.id, 'no_tip', '');
            expect(yield* enabled).toBe(true);
            const useful = yield* claimAt(routines, start + 9999999);
            yield* TestClock.setTime(start + 10000000);
            yield* routines.finish(useful.run.id, 'done', 'Goal reached');
            expect(yield* claimsAt(routines, start + 19999999)).toBe(false);
            expect(yield* enabled).toBe(false);
            const missing = yield* routines
              .mutate('other', { operation: 'remove', id: routine.id })
              .pipe(Effect.flip);
            expect(missing.message).toContain('not found');
          }),
        );
      }),
  );

  it.effect(
    'dispatch deferred by a new user turn restores the pending one-shot without a phantom run',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const now = 1000000;
        yield* open(file, (routines) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(now);
            yield* routines.mutate('mage', {
              operation: 'save',
              routine: { ...definition(), once: true },
            });
            yield* routines.observe('mage', { event: 'level_up', values: { level: 24 } });
            const claimed = yield* claimAt(routines, now + 1);
            yield* routines.defer(claimed.run.id, claimed.event);
            expect(yield* routines.history()).toHaveLength(0);
            expect((yield* routines.list('mage'))[0]?.enabled).toBe(true);
            expect(yield* claimsAt(routines, now + 2)).toBe(true);
          }),
        );
      }),
  );

  it.effect('overdue routines alternate when each run outlasts its interval and cooldown', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const start = 1000000;
      yield* open(file, (routines) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(start);
          for (const id of ['a', 'b']) {
            yield* routines.mutate('mage', {
              operation: 'save',
              routine: { ...definition(), id, triggers: [{ kind: 'interval', seconds: 60 }] },
            });
          }
          const selected: string[] = [];
          for (let round = 0; round < 4; round++) {
            const now = start + 60000 + round * 65000;
            const claimed = yield* claimAt(routines, now);
            selected.push(claimed.routine.id);
            yield* TestClock.setTime(now + 65000);
            yield* routines.finish(claimed.run.id, 'no_tip', '');
          }
          expect(selected).toEqual(['a', 'b', 'a', 'b']);
          expect((yield* routines.list('mage')).map((routine) => routine.id)).toEqual(['a', 'b']);
        }),
      );
    }),
  );
});
