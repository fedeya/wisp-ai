// @effect-migrated
import { Context, Effect, Latch, Layer } from 'effect';

/** The server's run: whether it has started stopping. */
export class Lifecycle extends Context.Service<
  Lifecycle,
  {
    /**
     * Opens once, when the server starts stopping or the desktop asks it to
     * stop. Work that would start something new checks it, so nothing begins
     * while the server's resources close.
     */
    readonly stopping: Latch.Latch;
  }
>()('@wisp/server/Lifecycle') {}

/** A server that has not started stopping. */
export const layer = Layer.effect(
  Lifecycle,
  Effect.map(Latch.make(), (stopping) => Lifecycle.of({ stopping })),
);
