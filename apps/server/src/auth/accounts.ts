// @effect-migrated
import { Context } from 'effect';
import type { Effect } from 'effect';
import type { HostOperationError } from '#/platform/errors';

/**
 * The account work the composition root still runs: the queue that runs one
 * account change at a time, and saving the default model. It goes away when
 * `account-operations.ts` migrates into this domain.
 */
export class AccountOperations extends Context.Service<
  AccountOperations,
  {
    /**
     * Runs one account change (sign-in, connection or model list) at a time.
     * Fails at once while another one or a chat turn is running.
     */
    readonly run: <A, E, R>(
      operation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | HostOperationError, R>;
    /** Saves the default model; fails while Wisp is stopping. */
    readonly saveModel: (model: string) => Effect.Effect<void, HostOperationError>;
  }
>()('@wisp/server/auth/AccountOperations') {}
