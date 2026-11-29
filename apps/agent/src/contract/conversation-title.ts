// @effect-migrated
import { Context } from 'effect';
import type { Effect } from 'effect';
import type { HostError } from '../execution/engine-errors.ts';

/** The title of the session's conversation, which the host keeps with the chat. */
export class Service extends Context.Service<
  Service,
  {
    /** Renames the conversation, and answers the title it kept. */
    readonly rename: (
      session: string,
      title: string,
    ) => Effect.Effect<{ readonly title: string }, HostError>;
  }
>()('@wisp/agent/ConversationTitle') {}
