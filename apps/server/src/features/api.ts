// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { refused } from '#/platform/errors';
import { Features } from './flags.ts';

/** The Desktop API's feature flag overrides. */
export const featureHandlers = HttpApiBuilder.group(
  DesktopApi,
  'features',
  Effect.fnUntraced(function* (handlers) {
    const features = yield* Features;
    return handlers.handleAll({
      set: ({ payload: { id, enabled } }) =>
        features.set(id, enabled).pipe(
          Effect.as({ ok: true } as const),
          // Refused with what Node's file system failed with, as before.
          Effect.mapError((error) =>
            refused(error._tag === 'PlatformError' ? (error.cause ?? error) : error),
          ),
        ),
    });
  }),
);
