import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { gateLayer, RoutineGate, routineFingerprint } from '#/routines';

function context(xp: number, x = 0.5) {
  return {
    sections: {
      character: { status: 'available', data: { level: 17, xp, xpMax: 9000, moneyCopper: 10 } },
      location: {
        status: 'available',
        data: { zone: 'Barrens', subzone: '', mapId: 10, x, y: 0.5 },
      },
    },
  };
}

const minute = 60_000;

describe('routineFingerprint', () => {
  it('ignores map coordinates but follows XP and quest changes', () => {
    expect(routineFingerprint(context(100, 0.1), 3)).toBe(routineFingerprint(context(100, 0.9), 3));
    expect(routineFingerprint(context(100), 3)).not.toBe(routineFingerprint(context(200), 3));
    expect(routineFingerprint(context(100), 3)).not.toBe(routineFingerprint(context(100), 4));
    expect(routineFingerprint(context(100), undefined)).toBeUndefined();
    expect(routineFingerprint({ character: 'mage' }, 3)).toBeUndefined();
  });

  it('reads the fields it keeps, in order, and leaves missing ones empty', () => {
    expect(routineFingerprint(context(100), 3)).toBe('[17,100,9000,10,"Barrens","",10,3]');
    const bare = {
      sections: {
        character: { status: 'available', data: {} },
        location: { status: 'available', data: { zone: 'Barrens' } },
      },
    };
    expect(routineFingerprint(bare, 3)).toBe('[null,null,null,null,"Barrens",null,null,3]');
    const unavailable = {
      sections: { ...bare.sections, location: { status: 'unavailable', data: {} } },
    };
    expect(routineFingerprint(unavailable, 3)).toBeUndefined();
  });
});

describe('RoutineGate', () => {
  it.effect('skips only interval runs after a quiet run with the same state', () =>
    Effect.gen(function* () {
      const gate = yield* RoutineGate;
      const finished = (status: 'no_tip' | 'done') =>
        gate.finished({ key: 'xp', status, fingerprint: 'same', usageLimited: false });
      yield* finished('no_tip');
      expect(yield* gate.unchanged('xp', 'interval', 'same')).toBe(true);
      expect(yield* gate.unchanged('xp', 'level_up', 'same')).toBe(false);
      expect(yield* gate.unchanged('xp', 'interval', 'changed')).toBe(false);
      expect(yield* gate.unchanged('other', 'interval', 'same')).toBe(false);
      yield* finished('done');
      expect(yield* gate.unchanged('xp', 'interval', 'same')).toBe(false);
    }).pipe(Effect.provide(gateLayer)),
  );

  it.effect('rechecks an unchanged snapshot at least every 30 minutes', () =>
    Effect.gen(function* () {
      const gate = yield* RoutineGate;
      yield* gate.finished({
        key: 'timer',
        status: 'no_tip',
        fingerprint: 'same',
        usageLimited: false,
      });
      yield* TestClock.adjust(29 * minute);
      expect(yield* gate.unchanged('timer', 'interval', 'same')).toBe(true);
      yield* TestClock.adjust(minute);
      expect(yield* gate.unchanged('timer', 'interval', 'same')).toBe(false);
    }).pipe(Effect.provide(gateLayer)),
  );

  it.effect('pauses routines on usage limits with growing backoff until a run succeeds', () =>
    Effect.gen(function* () {
      const gate = yield* RoutineGate;
      const limited = gate.finished({
        key: 'xp',
        status: 'error',
        fingerprint: undefined,
        usageLimited: true,
      });
      const pausedAt = Effect.fnUntraced(function* (at: number) {
        yield* TestClock.setTime(at);
        return yield* gate.paused;
      });
      yield* limited;
      expect(yield* pausedAt(29 * minute)).toBe(true);
      expect(yield* pausedAt(30 * minute)).toBe(false);
      yield* limited;
      expect(yield* pausedAt(89 * minute)).toBe(true);
      expect(yield* pausedAt(90 * minute)).toBe(false);
      yield* TestClock.setTime(0);
      yield* limited.pipe(Effect.repeat({ times: 4 }));
      expect(yield* pausedAt(4 * 60 * minute - 1)).toBe(true);
      expect(yield* pausedAt(4 * 60 * minute)).toBe(false);
      yield* TestClock.setTime(0);
      yield* gate.finished({
        key: 'xp',
        status: 'error',
        fingerprint: undefined,
        usageLimited: false,
      });
      expect(yield* pausedAt(1)).toBe(true);
      yield* TestClock.setTime(0);
      yield* gate.finished({
        key: 'xp',
        status: 'no_tip',
        fingerprint: undefined,
        usageLimited: false,
      });
      expect(yield* pausedAt(1)).toBe(false);
    }).pipe(Effect.provide(gateLayer)),
  );
});
