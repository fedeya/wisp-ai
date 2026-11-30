import { errorText } from '@wisp/agent/contract/errors';
import { Effect } from 'effect';

/** What the model reads when `call` fails, which is a test failure when it does not. */
export const failureText = <A, E>(call: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.flip(call)).then(errorText);
