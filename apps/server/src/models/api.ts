// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi, DesktopRequestError } from '@wisp/protocol/desktop-api';
import { AccountOperations } from '#/auth';
import { refused } from '#/platform/errors';
import { ModelConnections } from './connections.ts';

const ok = { ok: true } as const;

/** The Desktop API's model connection routes; each runs as an account change. */
export const connectionHandlers = HttpApiBuilder.group(
  DesktopApi,
  'connections',
  Effect.fnUntraced(function* (handlers) {
    const connections = yield* ModelConnections;
    const accounts = yield* AccountOperations;
    return handlers.handleAll({
      save: ({ payload }) => accounts.run(connections.save(payload)).pipe(Effect.mapError(refused)),
      test: ({ payload }) =>
        accounts.run(connections.test(payload)).pipe(Effect.as(ok), Effect.mapError(refused)),
      discover: ({ payload }) =>
        accounts.run(connections.discover(payload)).pipe(Effect.mapError(refused)),
      remove: ({ payload }) =>
        accounts.run(connections.remove(payload.id)).pipe(Effect.as(ok), Effect.mapError(refused)),
    });
  }),
);

/** The Desktop API's models: the ones the connections offer, and the default one. */
export const modelHandlers = HttpApiBuilder.group(
  DesktopApi,
  'models',
  Effect.fnUntraced(function* (handlers) {
    const connections = yield* ModelConnections;
    const accounts = yield* AccountOperations;
    return handlers.handleAll({
      list: () =>
        accounts
          .run(Effect.map(connections.models, (models) => ({ models })))
          .pipe(Effect.mapError(refused)),
      setDefault: ({ payload: { model } }) =>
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
