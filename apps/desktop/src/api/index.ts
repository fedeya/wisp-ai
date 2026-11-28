// @effect-migrated allow=effectRuns: the components' bridge calls are Promises their event handlers await
import { Effect } from 'effect';
import { layer as bridgeLayer } from './bridge';
import type { BridgeClient } from './bridge';
import { bridgeCall } from './calls';
import type { BridgeFailure } from './calls';
export { native, desktop } from './desktop';

/**
 * A typed bridge request for a component, such as
 * `bridge((client) => client.auth.cancel())`. It rejects as the bridge client
 * always has: with the Rust host's message, or the schema error of a payload
 * or reply that did not fit.
 */
export const bridge = <A, E extends BridgeFailure>(
  request: (client: BridgeClient) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    bridgeCall(request).pipe(
      Effect.mapError((error) => error.cause),
      Effect.provide(bridgeLayer),
    ),
  );

export type { DesktopInfo, Model, Mcp, Panel, Status } from '@wisp/protocol/desktop';
