import * as NodeServices from '@effect/platform-node/NodeServices';
import { describe, expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { routineDefinition } from '@wisp/protocol/routines';
import { CapabilitySettings } from '#/capabilities';
import {
  initialSession,
  SessionState,
  type Chat,
  type RoutinePresence,
  type Session,
} from '#/session';
import { TurnRunner, type TurnRequest } from '#/turns';
import { serverLogging } from '#/platform/logger';
import { RoutineRepository } from '../../src/routines/repo.ts';
import { start } from '../../src/routines/scheduler.ts';
import { logged } from '../logged.ts';
import { current, sessionState } from '../session-fixture.ts';
import { storage, temporaryDatabase } from '../storage-fixture.ts';

const decodeDefinition = Schema.decodeUnknownSync(routineDefinition);

/** A promise and the function that resolves it. */
function signal() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The routine repository on a database in a temporary folder, closed and removed with the scope. */
const temporaryRoutines = Effect.gen(function* () {
  const file = yield* temporaryDatabase;
  return Context.get(yield* Layer.build(storage(file)), RoutineRepository);
}).pipe(Effect.provide(NodeServices.layer));

interface SchedulerOptions {
  readonly routines: RoutineRepository['Service'];
  readonly session: SessionState['Service'];
  readonly run: (turn: TurnRequest) => Effect.Effect<Chat>;
  /** Whether a finished routine chat failed on a usage limit. */
  readonly usageLimited?: (chat: Pick<Chat, 'id'>) => boolean;
}

/** Leaves the turn's chat with `fields` in `session`, as a turn does, and returns it. */
const settle = (session: SessionState['Service'], turn: TurnRequest, fields: Partial<Chat>) =>
  session
    .stageChat(turn.chat.id, (chat) => ({ ...chat, ...fields }))
    .pipe(Effect.map(Option.getOrElse(() => ({ ...turn.chat, ...fields }))));

/** Starts the scheduler in a scope of its own; `stop` closes it. */
const startScheduler = Effect.fnUntraced(function* (options: SchedulerOptions) {
  const scope = yield* Scope.make();
  yield* start().pipe(
    Scope.provide(scope),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(RoutineRepository, options.routines),
        Layer.succeed(SessionState, options.session),
        Layer.mock(CapabilitySettings, {
          agentFile: 'agent-capabilities.json',
          enabled: () => Effect.succeed(true),
        }),
        Layer.mock(TurnRunner, {
          run: options.run,
          accepting: Effect.succeed(true),
          endedOnUsageLimit: (chat) => Effect.sync(() => options.usageLimited?.(chat) ?? false),
        }),
      ),
    ),
  );
  return { stop: Scope.close(scope, Exit.void) };
});

const presenceAt = (at: number, context: unknown = { character: 'mage' }): RoutinePresence => ({
  identity: 'mage',
  session: 'session',
  ready: true,
  at,
  context,
});

describe('RoutineScheduler', () => {
  it.effect('pausing while claim awaits dispatch blocks a run even with the same updatedAt', () =>
    Effect.gen(function* () {
      const routines = yield* temporaryRoutines;
      const start = 1_000_000;
      yield* TestClock.setTime(start);
      yield* routines.mutate('mage', {
        operation: 'save',
        routine: decodeDefinition({
          id: 'review',
          title: 'Review',
          instruction: 'Review current state.',
          triggers: [{ kind: 'event', event: 'bags_changed' }],
          cooldownSeconds: 60,
        }),
      });
      yield* routines.observe('mage', { event: 'bags_changed', values: {} });
      const claimed = yield* Deferred.make<void>();
      const releaseClaim = yield* Deferred.make<void>();
      let claims = 0;
      // The first claim waits after claiming, so the routine can be paused meanwhile.
      const claiming = {
        ...routines,
        claim: (characterKey: string) =>
          Effect.gen(function* () {
            const result = yield* routines.claim(characterKey);
            if (++claims === 1) {
              expect(Option.getOrUndefined(result)?.routine.updatedAt).toBe(start);
              expect(Option.getOrUndefined(result)?.routine.enabled).toBe(true);
              yield* Deferred.succeed(claimed, undefined);
              yield* Deferred.await(releaseClaim);
            }
            return result;
          }),
      };
      let settled = signal();
      // The scheduler commits once a dispatch settles.
      const session = sessionState(
        {
          ...initialSession(),
          activeTransport: 'session',
          currentCharacterKey: 'mage',
          routinePresence: presenceAt(start),
        },
        () => settled.resolve(),
      );
      const state = () => current(session);
      const run = vi.fn((turn: TurnRequest) => settle(session, turn, { status: 'done' }));
      // Start one tick before the mutation timestamp, so save, claim and pause
      // all happen in the same millisecond.
      yield* TestClock.setTime(start - 3000);
      const { stop } = yield* startScheduler({ routines: claiming, session, run });
      yield* TestClock.adjust('3 seconds');
      yield* Deferred.await(claimed);
      expect(yield* routines.history()).toHaveLength(1);
      expect((yield* routines.history())[0]?.status).toBe('running');
      // The clock is at `start`: the pause keeps the routine's `updatedAt`.
      yield* routines.mutate('mage', { operation: 'pause', id: 'review' });
      expect((yield* routines.list('mage'))[0]).toMatchObject({ enabled: false, updatedAt: start });
      yield* Deferred.succeed(releaseClaim, undefined);
      yield* Effect.promise(() => settled.promise);
      expect(run).not.toHaveBeenCalled();
      expect(state().chats).toEqual([]);
      expect(yield* routines.history()).toEqual([]);
      expect((yield* routines.list('mage'))[0]?.enabled).toBe(false);
      expect(yield* logged('routine.dispatch_failed')).toEqual([]);
      expect(claims).toBe(1);

      settled = signal();
      yield* TestClock.adjust('3 seconds');
      yield* Effect.promise(() => settled.promise);
      expect(run).not.toHaveBeenCalled();
      expect(yield* routines.history()).toEqual([]);
      expect(state().chats).toEqual([]);
      expect((yield* routines.list('mage'))[0]?.enabled).toBe(false);

      // The clock is at `start + 3000` now.
      yield* routines.mutate('mage', { operation: 'resume', id: 'review' });
      yield* routines.observe('mage', { event: 'bags_changed', values: {} });
      settled = signal();
      yield* TestClock.adjust('3 seconds');
      yield* Effect.promise(() => settled.promise);
      yield* stop;
      expect(run).toHaveBeenCalledTimes(1);
      expect(state().chats).toHaveLength(1);
      expect(yield* routines.history()).toHaveLength(1);
      expect((yield* routines.history())[0]?.status).toBe('done');
      expect((yield* routines.list('mage'))[0]?.enabled).toBe(true);
      expect(yield* logged('routine.dispatch_failed')).toEqual([]);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('a 65-second automatic turn yields to the next routine without overlapping turns', () =>
    Effect.gen(function* () {
      const routines = yield* temporaryRoutines;
      const start = 1_000_000;
      yield* TestClock.setTime(start);
      for (const id of ['a', 'b']) {
        yield* routines.mutate('mage', {
          operation: 'save',
          routine: decodeDefinition({
            id: id,
            title: id,
            instruction: 'Review current state.',
            triggers: [{ kind: 'interval', seconds: 60 }],
            cooldownSeconds: 60,
          }),
        });
      }
      yield* TestClock.setTime(start + 57000);
      const presence = presenceAt(start + 57000);
      const startedA = signal();
      const startedB = signal();
      const releaseA = signal();
      const releaseB = signal();
      let settled = signal();
      // The scheduler commits once a dispatch settles.
      const session = sessionState(
        {
          ...initialSession(),
          activeTransport: 'session',
          currentCharacterKey: 'mage',
          routinePresence: presence,
        },
        () => settled.resolve(),
      );
      const selected: string[] = [];
      let active = 0;
      let maxActive = 0;
      const run = (turn: TurnRequest) =>
        Effect.gen(function* () {
          selected.push(turn.chat.routineId ?? '');
          active++;
          maxActive = Math.max(maxActive, active);
          yield* settle(session, turn, { status: 'working' });
          yield* Effect.promise(async () => {
            if (selected.length === 1) {
              startedA.resolve();
              await releaseA.promise;
            } else {
              startedB.resolve();
              await releaseB.promise;
            }
          });
          active--;
          return yield* settle(session, turn, { status: 'done' });
        });
      const { stop } = yield* startScheduler({ routines, session, run });
      yield* TestClock.adjust('3 seconds');
      yield* Effect.promise(() => startedA.promise);
      expect(selected).toEqual(['a']);
      expect((yield* routines.history())[0]?.startedAt).toBe(start + 60000);

      // The running routine holds the ticks: none starts another turn.
      yield* TestClock.adjust('65 seconds');
      expect(selected).toEqual(['a']);
      expect(active).toBe(1);
      // Refresh the same valid character/session presence so staleness cannot block B.
      const at = start + 125000;
      yield* session.stage((state) => ({ ...state, routinePresence: { ...presence, at } }));
      releaseA.resolve();
      yield* Effect.promise(() => settled.promise);
      expect((yield* routines.history())[0]?.finishedAt).toBe(start + 125000);

      // The next tick comes on the next 3-second window, a second later.
      settled = signal();
      yield* TestClock.adjust('999 millis');
      expect(selected).toEqual(['a']);
      yield* TestClock.adjust('1 millis');
      yield* Effect.promise(() => startedB.promise);
      expect(selected).toEqual(['a', 'b']);
      expect(active).toBe(1);
      expect(maxActive).toBe(1);
      expect((yield* routines.history()).map((entry) => entry.routineId)).toEqual(['a', 'b']);
      expect((yield* routines.history())[1]?.startedAt).toBe(start + 126000);
      releaseB.resolve();
      yield* Effect.promise(() => settled.promise);
      yield* stop;
      expect((yield* routines.history()).map((entry) => entry.status)).toEqual(['done', 'done']);
      expect(yield* logged('routine.dispatch_failed')).toEqual([]);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('closing the scope waits for the routine that is running', () =>
    Effect.gen(function* () {
      const routines = yield* temporaryRoutines;
      const start = 1_000_000;
      yield* TestClock.setTime(start);
      yield* routines.mutate('mage', {
        operation: 'save',
        routine: decodeDefinition({
          id: 'review',
          title: 'Review',
          instruction: 'Review current state.',
          triggers: [{ kind: 'interval', seconds: 60 }],
          cooldownSeconds: 60,
        }),
      });
      yield* TestClock.setTime(start + 57000);
      const session = sessionState({
        ...initialSession(),
        activeTransport: 'session',
        currentCharacterKey: 'mage',
        routinePresence: presenceAt(start + 57000),
      });
      const started = signal();
      const release = signal();
      const run = (turn: TurnRequest) =>
        Effect.promise(async () => {
          started.resolve();
          await release.promise;
        }).pipe(Effect.andThen(settle(session, turn, { status: 'interrupted' })));
      const { stop } = yield* startScheduler({ routines, session, run });
      yield* TestClock.adjust('3 seconds');
      yield* Effect.promise(() => started.promise);
      const stopped = yield* Effect.forkChild(stop);
      yield* Effect.yieldNow;
      expect(stopped.pollUnsafe()).toBeUndefined();
      release.resolve();
      yield* Fiber.await(stopped);
      // The run is recorded as it ended, not left running.
      expect((yield* routines.history()).map((entry) => entry.status)).toEqual(['interrupted']);
    }).pipe(Effect.provide(serverLogging)),
  );

  it.effect('the scheduler skips unchanged quiet intervals and stops after a usage limit', () =>
    Effect.gen(function* () {
      const routines = yield* temporaryRoutines;
      // Saved at the clock's time, which the test keeps in `now`.
      const save = (instruction: string) =>
        routines.mutate('mage', {
          operation: 'save',
          routine: decodeDefinition({
            id: 'xp',
            title: 'XP',
            instruction,
            triggers: [{ kind: 'interval', seconds: 60 }],
            cooldownSeconds: 60,
          }),
        });
      let now = 1_000_000;
      yield* TestClock.setTime(now);
      yield* save('Tell me when I can level up.');
      let settled = signal();
      const session = sessionState(
        {
          ...initialSession(),
          activeTransport: 'session',
          currentCharacterKey: 'mage',
          questRevision: 1,
        },
        () => settled.resolve(),
      );
      const context = (xp: number) => ({
        sections: {
          character: {
            status: 'available',
            data: { level: 17, xp, xpMax: 9000, moneyCopper: 10 },
          },
          location: {
            status: 'available',
            data: { zone: 'Barrens', subzone: '', mapId: 10, x: 0.5, y: 0.5 },
          },
        },
      });
      const stage = (f: (state: Session) => Session) => session.stage(f);
      const present = (xp: number, at: number) =>
        stage((state) => ({ ...state, routinePresence: presenceAt(at, context(xp)) }));
      const nextQuests = stage((state) => ({
        ...state,
        questRevision: (state.questRevision ?? 0) + 1,
      }));
      const outcomes: Array<'quiet' | 'limit'> = ['quiet', 'quiet', 'quiet', 'limit'];
      const limited = new Set<string>();
      let runs = 0;
      let claims = 0;
      const { stop } = yield* startScheduler({
        routines: {
          ...routines,
          claim: (characterKey) => Effect.suspend(() => (claims++, routines.claim(characterKey))),
        },
        session,
        // The turn runner classifies limits from error codes; the text may not say so.
        usageLimited: (chat) => limited.has(chat.id),
        run: (turn) =>
          Effect.suspend(() => {
            const outcome = outcomes[runs++];
            if (outcome === 'limit') {
              limited.add(turn.chat.id);
              return settle(session, turn, {
                status: 'error',
                messages: [...turn.chat.messages, { role: 'system', text: 'Private plan details' }],
              });
            }
            return settle(session, turn, { status: 'done', tipSkipped: true });
          }),
      });
      // A minute passes without the character, so no tick dispatches; then the
      // addon reports it again and the next tick dispatches the routine that is due.
      const minute = (xp = 100) =>
        Effect.gen(function* () {
          yield* stage((state) => ({ ...state, routinePresence: undefined }));
          yield* TestClock.adjust('57 seconds');
          now += 57_000;
          yield* present(xp, now);
          settled = signal();
          yield* TestClock.adjust('3 seconds');
          now += 3_000;
          yield* Effect.promise(() => settled.promise);
        });
      yield* minute();
      expect(runs).toBe(1);

      // Same XP, zone and quests: the next interval is dropped without a model turn.
      yield* minute();
      expect(runs).toBe(1);
      expect(yield* routines.history()).toHaveLength(1);

      // Editing the routine evaluates the new instruction even with the same state.
      yield* save('Tell me when I am close to leveling up.');
      yield* minute();
      expect(runs).toBe(2);

      // New XP: the routine runs again.
      yield* minute(400);
      expect(runs).toBe(3);

      // Quests changed, then the turn fails on a usage limit.
      yield* nextQuests;
      yield* minute(400);
      expect(runs).toBe(4);
      expect((yield* routines.history()).at(-1)?.status).toBe('error');

      // Further intervals wait out the 30-minute pause: no tick dispatches.
      const claimsBefore = claims;
      for (let i = 0; i < 5; i++) {
        yield* nextQuests;
        yield* present(100, now);
        yield* TestClock.adjust('60 seconds');
        now += 60_000;
      }
      expect(claims).toBe(claimsBefore);
      expect(runs).toBe(4);
      yield* stop;
    }).pipe(Effect.provide(serverLogging)),
  );
});
