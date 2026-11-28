// @effect-migrated allow=effectRuns: the components' server calls are Promises their event handlers await
import { Effect } from 'effect';
import { layer as serverLayer } from './server';
import type { ServerClient } from './server';
import { serverCall } from './calls';
import type { ServerFailure } from './calls';
export { native, desktop } from './desktop';

/**
 * A typed server request for a component, such as
 * `callServer((client) => client.auth.cancel())`. It rejects as the server client
 * always has: with the Rust host's message, or the schema error of a payload
 * or reply that did not fit.
 */
export const callServer = <A, E extends ServerFailure>(
  request: (client: ServerClient) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    serverCall(request).pipe(
      Effect.mapError((error) => error.cause),
      Effect.provide(serverLayer),
    ),
  );

export type { DesktopInfo, Model, Mcp, Panel, Status } from '@wisp/protocol/desktop';
