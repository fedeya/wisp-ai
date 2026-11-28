// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { AccountOperations } from '#/auth';
import { refused } from '../errors.ts';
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
