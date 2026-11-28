// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi, DesktopRequestError } from '@wisp/protocol/desktop-api';
import { refused } from '../errors.ts';
import { ModelConnections } from '../models/connections.ts';
import { AccountOperations } from './accounts.ts';
import { ChatGPTAuth } from './chatgpt.ts';

/** The Desktop API's account routes: the ChatGPT sign-in and the default model. */
export const desktopHandlers = HttpApiBuilder.group(
  DesktopApi,
  'auth',
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* ChatGPTAuth;
    const connections = yield* ModelConnections;
    const accounts = yield* AccountOperations;
    return handlers.handleAll({
      models: () =>
        accounts
          .run(Effect.map(connections.models, (models) => ({ models })))
          .pipe(Effect.mapError(refused)),
      start: ({ payload }) =>
        accounts
          .run(auth.beginSignIn({ profileId: payload.profileId, newAccount: payload.newAccount }))
          .pipe(Effect.mapError(refused)),
      cancel: () => auth.cancel.pipe(Effect.andThen(auth.state)),
      disconnect: () => accounts.run(auth.disconnect).pipe(Effect.mapError(refused)),
      select: ({ payload }) =>
        accounts.run(auth.select(payload.profileId)).pipe(Effect.mapError(refused)),
      model: ({ payload: { model } }) =>
        accounts
          .run(
            Effect.gen(function* () {
              if (!(yield* connections.models).some((m) => m.slug === model)) {
                return yield* new DesktopRequestError({ message: 'Choose an available model.' });
              }
              yield* accounts.saveModel(model);
            }),
          )
          .pipe(Effect.as({ ok: true as const, model }), Effect.mapError(refused)),
    });
  }),
);
