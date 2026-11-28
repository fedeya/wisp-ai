// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { AccountOperations } from '#/auth';
import { refused } from '../../errors.ts';
import { WebSearch } from './index.ts';

/** The Desktop API's web search settings; each runs as an account change. */
export const desktopHandlers = HttpApiBuilder.group(
  DesktopApi,
  'search',
  Effect.fnUntraced(function* (handlers) {
    const webSearch = yield* WebSearch;
    const accounts = yield* AccountOperations;
    return handlers.handleAll({
      save: ({ payload }) => accounts.run(webSearch.save(payload)).pipe(Effect.mapError(refused)),
      test: ({ payload }) =>
        accounts
          .run(webSearch.test(payload))
          .pipe(Effect.as({ ok: true } as const), Effect.mapError(refused)),
      removeExa: () => accounts.run(webSearch.removeExa).pipe(Effect.mapError(refused)),
    });
  }),
);
