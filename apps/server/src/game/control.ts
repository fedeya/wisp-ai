// @effect-migrated
import { Effect, Layer, SubscriptionRef } from 'effect';
import { HostOperationError } from '#/platform/errors';
import { Lifecycle } from '#/platform/lifecycle';
import { SessionState } from '#/session';
import { Settings } from '#/settings';
import { GameControl } from './api.ts';
import { AppUpdate } from './app-update.ts';
import { GameTransport } from './transport-connection.ts';

/** The desktop's control of the game connection, on the game transport. */
export const layer = Layer.effect(
  GameControl,
  Effect.gen(function* () {
    const appUpdate = yield* AppUpdate;
    const transport = yield* GameTransport;
    const session = yield* SessionState;
    const settings = yield* Settings;
    const { stopping } = yield* Lifecycle;
    return GameControl.of({
      setAppUpdate: (version) => SubscriptionRef.set(appUpdate, version),
      setWowTransport: (input) =>
        transport
          .serialize(
            Effect.gen(function* () {
              if (stopping.isOpen()) return yield* Effect.fail(Error('Wisp is stopping.'));
              if (input.action === 'pause') {
                if ((yield* session.get).chats.some((chat) => chat.status === 'working')) {
                  return yield* Effect.fail(
                    Error('Wait for the active turn before installing the addon.'),
                  );
                }
                yield* transport.disconnect;
              } else {
                yield* transport.connect(
                  input.wow ?? (yield* settings.get).wow,
                  input.wow !== undefined,
                );
              }
            }),
          )
          .pipe(Effect.mapError((cause) => new HostOperationError({ cause }))),
    });
  }),
);
