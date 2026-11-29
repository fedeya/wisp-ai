// @effect-migrated
import { Context } from 'effect';
import type { Effect } from 'effect';
import type { WebSearchQuery } from '@wisp/protocol/search';
import type { HostError } from '../execution/engine-errors.ts';
import type { HostReading } from './host-reading.ts';

/** Public web search, which the host runs with the player's ChatGPT sign-in or Exa key. */
export class Service extends Context.Service<
  Service,
  {
    /** Searches within the query's budget; the result is what the model reads. */
    readonly search: (
      session: string,
      query: WebSearchQuery,
    ) => Effect.Effect<HostReading, HostError>;
  }
>()('@wisp/agent/WebSearch') {}
