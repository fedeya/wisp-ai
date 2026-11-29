// @effect-migrated
import { Context, Effect, Layer, Option, Ref } from 'effect';
import type { Connection, GameCall } from '@wisp/wow-bridge';
import { SessionState } from '#/session';

/**
 * The addon's running transport, if WoW is connected. The game transport
 * replaces it as it connects and disconnects; everything else reads it.
 */
export class GameConnection extends Context.Service<
  GameConnection,
  {
    /** The running transport, if WoW is connected. */
    readonly current: Effect.Effect<Option.Option<Connection>>;
    /** Asks the running transport; fails when WoW is not connected. */
    readonly request: (call: GameCall) => Effect.Effect<unknown, Error>;
    /** Whether the addon has acknowledged a snapshot published while the agent was ready. */
    readonly gameConnected: Effect.Effect<boolean>;
    /** Replaces the running transport. Only the game transport calls it. */
    readonly set: (connection: Option.Option<Connection>) => Effect.Effect<void>;
  }
>()('@wisp/server/game/GameConnection') {}

/** No transport until the game transport connects one. */
export const layer = Layer.effect(
  GameConnection,
  Effect.gen(function* () {
    const session = yield* SessionState;
    const running = yield* Ref.make(Option.none<Connection>());
    return GameConnection.of({
      current: Ref.get(running),
      request: (call) =>
        Effect.flatMap(
          Ref.get(running),
          Option.match({
            onNone: () => Effect.fail(Error('No active connection for this character')),
            onSome: (connection) => connection.request(call),
          }),
        ),
      gameConnected: Effect.gen(function* () {
        const connection = yield* Ref.get(running);
        const { activeTransport } = yield* session.get;
        return Option.match(connection, {
          onNone: () => false,
          onSome: (connection) => {
            const status = connection.status();
            return Boolean(status.ready && status.session === activeTransport);
          },
        });
      }),
      set: (connection) => Ref.set(running, connection),
    });
  }),
);
