import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { Effect, Option, Schema, Tracer } from 'effect';
import { TestClock } from 'effect/testing';
import { routineDefinition } from '@wisp/protocol/routines';
import { panelContent } from '@wisp/agent/contract/panels';
import { SqlDatabase } from '@wisp/db/sql-database';
import { PanelRepository } from '#/panels';
import { RoutineRepository } from '#/routines';
import { storage, temporaryDatabase } from './storage-fixture.ts';

const decodeDefinition = Schema.decodeUnknownSync(routineDefinition);
const decodePanel = Schema.decodeUnknownSync(panelContent);

/** A tracer that records the text of every SQL statement the client runs. */
const recordingTracer = (queries: string[]) => {
  class RecordingSpan extends Tracer.NativeSpan {
    override attribute(key: string, value: unknown) {
      if (key === 'db.query.text' && typeof value === 'string') {
        queries.push(value);
      }
      super.attribute(key, value);
    }
  }
  return Tracer.make({ span: (options) => new RecordingSpan(options) });
};

layer(NodeServices.layer)('RoutineRepository with a large history', (it) => {
  it.effect('routine polling and mutations stay bounded with a large silent-run history', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* Effect.gen(function* () {
        const routines = yield* RoutineRepository;
        const { db } = yield* SqlDatabase;
        const client = db.$client;
        const definition = decodeDefinition({
          id: 'review',
          title: 'Review',
          instruction: 'Review spells',
          triggers: [{ kind: 'interval', seconds: 60 }],
          cooldownSeconds: 60,
        });
        yield* TestClock.setTime(100000);
        yield* routines.mutate('mage', { operation: 'save', routine: definition });
        yield* client.unsafe(`
          WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 24999)
          INSERT INTO routine_runs(id,character_key,routine_id,sort_index,title,started_at,finished_at,event,status,summary,extras)
          SELECT 'old-' || i, 'mage', 'review', i, 'Old run', i, i + 1, 'interval',
            CASE WHEN i IN (5, 100, 1000) THEN 'done' ELSE 'no_tip' END,
            'Summary ' || i, '{"keep":true}'
          FROM n
        `);
        const queries: string[] = [];
        const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withTracer(recordingTracer(queries)));

        yield* TestClock.setTime(100001);
        expect(Option.isNone(yield* traced(routines.claim('mage')))).toBe(true);
        expect(queries.some((query) => /from "routine_runs"/i.test(query))).toBe(false);
        queries.length = 0;
        yield* TestClock.setTime(200000);
        const claimed = yield* traced(routines.claim('mage')).pipe(
          Effect.flatMap(Effect.fromOption),
        );
        expect(claimed.previous).toEqual(['Summary 5', 'Summary 100', 'Summary 1000']);
        yield* TestClock.setTime(200001);
        yield* traced(routines.finish(claimed.run.id, 'done', 'New summary'));
        const recent = yield* traced(
          routines.history({
            characterKey: 'mage',
            routineId: 'review',
            includeSilent: false,
            limit: 2,
          }),
        );
        expect(recent.map((run) => run.summary)).toEqual(['Summary 1000', 'New summary']);
        const old = yield* traced(routines.getRun('old-3')).pipe(Effect.flatMap(Effect.fromOption));
        expect(old.status).toBe('no_tip');
        const historyReads = queries.filter((query) => /select .*from "routine_runs"/i.test(query));
        expect(historyReads.length).toBeGreaterThan(0);
        expect(historyReads.every((query) => /where|limit|max\(/i.test(query))).toBe(true);
        // Neither ordering a new run nor looking up previous recommendations sorts the full history.
        const plans = yield* Effect.forEach(
          [
            'EXPLAIN QUERY PLAN SELECT max(sort_index) FROM routine_runs',
            "EXPLAIN QUERY PLAN SELECT summary FROM routine_runs WHERE character_key='mage' AND routine_id='review' AND status='done' ORDER BY sort_index DESC LIMIT 3",
            "EXPLAIN QUERY PLAN SELECT id FROM routine_runs WHERE character_key='mage' AND status <> 'no_tip' ORDER BY sort_index DESC LIMIT 50",
          ],
          (query) =>
            client
              .unsafe<{ detail: string }>(query)
              .pipe(Effect.map((rows) => rows.map((row) => String(row.detail)))),
        );
        expect(plans.flat().every((plan) => !plan.includes('TEMP B-TREE'))).toBe(true);
        expect(plans.flat().every((plan) => plan.includes('INDEX'))).toBe(true);
        expect(
          yield* client.unsafe<{ extras: string }>(
            "SELECT extras FROM routine_runs WHERE id='old-3'",
          ),
        ).toEqual([{ extras: '{"keep":true}' }]);
      }).pipe(Effect.provide(storage(file)));
    }),
  );
});

layer(NodeServices.layer)('the legacy JSON import', (it) => {
  it.effect('runs while the repositories are built, not again on each write', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* Effect.gen(function* () {
        const routines = yield* RoutineRepository;
        const panels = yield* PanelRepository;
        const queries: string[] = [];
        const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withTracer(recordingTracer(queries)));
        yield* traced(
          routines.mutate('mage', {
            operation: 'save',
            routine: decodeDefinition({
              id: 'review',
              title: 'Review',
              instruction: 'Review spells',
              triggers: [{ kind: 'interval', seconds: 60 }],
            }),
          }),
        );
        yield* traced(routines.observe('mage', { event: 'level_up', values: { level: 2 } }));
        yield* traced(routines.claim('mage'));
        yield* traced(
          panels.mutate('mage', {
            operation: 'save',
            panel: decodePanel({
              id: 'goal',
              title: 'Goal',
              ui: [{ id: 'card', kind: 'card', title: 'Goal' }],
            }),
          }),
        );
        expect(queries.length).toBeGreaterThan(0);
        // The import's completion marker is kept in `metadata`.
        expect(queries.filter((query) => /"metadata"/i.test(query))).toEqual([]);
      }).pipe(Effect.provide(storage(file)));
    }),
  );
});
