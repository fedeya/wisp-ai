// @effect-migrated
import type { RoutineRun } from '@wisp/protocol/routines';
import { Clock, Context, Effect, Layer, Option, Ref, Schema } from 'effect';

const USAGE_PAUSE_MS = 30 * 60_000;
const MAX_USAGE_PAUSE_MS = 4 * 60 * 60_000;
// Conditions outside the fingerprint (timers, cooldowns) still get a fresh
// check at least this often while the snapshot stays the same.
const QUIET_RECHECK_MS = 30 * 60_000;

/** An addon reading's section with the fields a routine tick reacts to. */
const available = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ status: Schema.Literal('available'), data: Schema.Struct(fields) });
const field = Schema.optional(Schema.Unknown);
/** The parts of a routine tick's context that a read-only routine can react to. */
const TickContext = Schema.Struct({
  sections: Schema.Struct({
    character: available({ level: field, xp: field, xpMax: field, moneyCopper: field }),
    location: available({ zone: field, subzone: field, mapId: field }),
  }),
});
const decodeTickContext = Schema.decodeUnknownOption(TickContext);

// The parts of a routine tick that a read-only routine can react to. Map
// coordinates are left out: walking alone should not trigger another run.
export function routineFingerprint(context: unknown, questRevision: number | undefined) {
  const tick = decodeTickContext(context);
  if (Option.isNone(tick) || questRevision === undefined) {
    return undefined;
  }
  const { character, location } = tick.value.sections;
  return JSON.stringify([
    character.data.level,
    character.data.xp,
    character.data.xpMax,
    character.data.moneyCopper,
    location.data.zone,
    location.data.subzone,
    location.data.mapId,
    questRevision,
  ]);
}

/** How a routine's run ended, as the gate reads it. */
interface FinishedRun {
  /** The routine's character, id and definition version. */
  readonly key: string;
  readonly status: RoutineRun['status'];
  readonly fingerprint: string | undefined;
  /** Whether the run failed on the model's usage limit. */
  readonly usageLimited: boolean;
}

/**
 * Keeps routines from spending model quota when they cannot help: a usage
 * limit pauses every routine with growing backoff, and an interval run whose
 * game state is unchanged since a run that had nothing to say is skipped.
 */
export class RoutineGate extends Context.Service<
  RoutineGate,
  {
    /** Whether a usage limit pauses every routine now. */
    readonly paused: Effect.Effect<boolean>;
    /**
     * Whether `key`'s interval run would see the state its last quiet run saw,
     * less than 30 minutes ago.
     */
    readonly unchanged: (
      key: string,
      event: string,
      fingerprint: string | undefined,
    ) => Effect.Effect<boolean>;
    /** Records how a routine's run ended. */
    readonly finished: (run: FinishedRun) => Effect.Effect<void>;
  }
>()('@wisp/server/routines/RoutineGate') {}

interface GateState {
  readonly pausedUntil: number;
  readonly usagePause: number;
  /**
   * The last quiet run, keyed by character, routine and definition version,
   * so an edited routine or another character's routine is always evaluated
   * on its own.
   */
  readonly quiet: ReadonlyMap<string, { readonly fingerprint: string; readonly at: number }>;
}

/** A gate that pauses nothing and remembers no quiet run yet. */
export const layer = Layer.effect(
  RoutineGate,
  Effect.gen(function* () {
    const state = yield* Ref.make<GateState>({ pausedUntil: 0, usagePause: 0, quiet: new Map() });
    return RoutineGate.of({
      paused: Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        return now < (yield* Ref.get(state)).pausedUntil;
      }),
      unchanged: Effect.fn('RoutineGate.unchanged')(function* (key, event, fingerprint) {
        const now = yield* Clock.currentTimeMillis;
        const last = (yield* Ref.get(state)).quiet.get(key);
        return (
          event === 'interval' &&
          !!fingerprint &&
          last?.fingerprint === fingerprint &&
          now - last.at < QUIET_RECHECK_MS
        );
      }),
      finished: Effect.fn('RoutineGate.finished')(function* (run) {
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.update(state, (current) => {
          const pause = run.usageLimited
            ? Math.min(
                current.usagePause ? current.usagePause * 2 : USAGE_PAUSE_MS,
                MAX_USAGE_PAUSE_MS,
              )
            : undefined;
          const quiet = new Map(current.quiet);
          if (run.status === 'no_tip' && run.fingerprint) {
            quiet.set(run.key, { fingerprint: run.fingerprint, at: now });
          } else {
            quiet.delete(run.key);
          }
          if (pause !== undefined) {
            return { pausedUntil: now + pause, usagePause: pause, quiet };
          }
          if (run.status === 'done' || run.status === 'no_tip') {
            return { pausedUntil: 0, usagePause: 0, quiet };
          }
          return { ...current, quiet };
        });
      }),
    });
  }),
);
