// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { refused } from '#/platform/errors';
import { AccountOperations } from './accounts.ts';
import { ChatGPTAuth } from './chatgpt.ts';

/** The Desktop API's account routes: the ChatGPT sign-in and its profiles. */
export const authHandlers = HttpApiBuilder.group(
  DesktopApi,
  'auth',
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* ChatGPTAuth;
    const accounts = yield* AccountOperations;
    return handlers.handleAll({
      start: ({ payload }) =>
        accounts
          .run(auth.beginSignIn({ profileId: payload.profileId, newAccount: payload.newAccount }))
          .pipe(Effect.mapError(refused)),
      cancel: () => auth.cancel.pipe(Effect.andThen(auth.state)),
      disconnect: () => accounts.run(auth.disconnect).pipe(Effect.mapError(refused)),
      select: ({ payload }) =>
        accounts.run(auth.select(payload.profileId)).pipe(Effect.mapError(refused)),
    });
  }),
);
