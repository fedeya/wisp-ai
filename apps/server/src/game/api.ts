// @effect-migrated
import { Context, Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import type { WowTransportInput } from '@wisp/protocol/desktop-api';
import { refused } from '#/platform/errors';
import type { HostOperationError } from '#/platform/errors';
import { SnapshotPublisher } from './snapshot-publisher.ts';

/** The game connection's state the composition root still keeps. */
export class GameControl extends Context.Service<
  GameControl,
  {
    /** Records the newer app version the desktop found, or null for none; the addon announces it. */
    readonly setAppUpdate: (version: string | null) => Effect.Effect<void>;
    /** Pauses the WoW transport for an addon install, or resumes it, optionally on another folder. */
    readonly setWowTransport: (input: WowTransportInput) => Effect.Effect<void, HostOperationError>;
  }
>()('@wisp/server/game/GameControl') {}

const ok = { ok: true } as const;

/** The Desktop API's app update report, which the addon shows. */
export const appUpdateHandlers = HttpApiBuilder.group(
  DesktopApi,
  'appUpdate',
  Effect.fnUntraced(function* (handlers) {
    const game = yield* GameControl;
    const snapshot = yield* SnapshotPublisher;
    return handlers.handleAll({
      report: ({ payload }) =>
        game.setAppUpdate(payload.version).pipe(Effect.andThen(snapshot.invalidate), Effect.as(ok)),
    });
  }),
);

/** The Rust host's pause and resume of the WoW transport around addon installs. */
export const addonHandlers = HttpApiBuilder.group(
  DesktopApi,
  'addon',
  Effect.fnUntraced(function* (handlers) {
    const game = yield* GameControl;
    return handlers.handleAll({
      transport: ({ payload }) =>
        game.setWowTransport(payload).pipe(Effect.as(ok), Effect.mapError(refused)),
    });
  }),
);
