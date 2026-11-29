// @effect-migrated
import { Context } from 'effect';
import type { Effect } from 'effect';
import type { Routine, routineEvents, RoutineInput, RoutineRun } from '@wisp/protocol/routines';
import type { HostError } from './errors.ts';

/**
 * What a routine operation answers, which the model reads: what routines can
 * react to, one routine with its recent runs, or the character's routines.
 */
export type RoutineReading =
  | {
      readonly events: typeof routineEvents;
      readonly interval: { readonly minimumSeconds: number; readonly onlineOnly: boolean };
      readonly filters: readonly string[];
      readonly semantics: string;
    }
  | { readonly routine: Routine | null; readonly runs: readonly RoutineRun[] }
  | { readonly routines: readonly Routine[] };

/** The routines of a session's character, which the host stores and runs. */
export class Service extends Context.Service<
  Service,
  {
    /** Reads the catalog, lists, reads or changes a routine; the result is what the model reads. */
    readonly manage: (
      session: string,
      input: RoutineInput,
    ) => Effect.Effect<RoutineReading, HostError>;
  }
>()('@wisp/agent/Routines') {}
