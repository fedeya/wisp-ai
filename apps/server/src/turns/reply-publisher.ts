// @effect-migrated
import { Context } from 'effect';
import type { Effect } from 'effect';

/**
 * What the turn runner needs from whoever shows the session to the player;
 * the server gives it the addon snapshot's `flush`. The runner waits for it:
 * building the snapshot reads the routines from the database first, and the
 * next engine event edits the chat in place, so a change stream, whose
 * subscriber runs on a fiber of its own, could publish the reply after that
 * event replaced the preview it was meant to show.
 */
export class ReplyPublisher extends Context.Service<
  ReplyPublisher,
  {
    /**
     * Shows the session as it is now, without the coalescing window that its
     * changes publish in: a reply's first text, and the progress of what it
     * presents. The runner calls it after the commit that stores the change.
     */
    readonly publishNow: Effect.Effect<void>;
  }
>()('@wisp/server/turns/ReplyPublisher') {}
