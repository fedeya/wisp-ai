// @effect-migrated
import { Context } from 'effect';
import type { Effect } from 'effect';
import type { RoutineInput } from '@wisp/protocol/routines';
import type { HostError } from '../execution/engine-errors.ts';
import type { HostReading } from './host-reading.ts';

/** The routines of a session's character, which the host stores and runs. */
export class Service extends Context.Service<
  Service,
  {
    /** Reads the catalog, lists, reads or changes a routine; the result is what the model reads. */
    readonly manage: (
      session: string,
      input: RoutineInput,
    ) => Effect.Effect<HostReading, HostError>;
  }
>()('@wisp/agent/Routines') {}
