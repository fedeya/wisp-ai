// @effect-migrated
import { Context, Latch, Layer } from 'effect';

/**
 * Opens once, when the agent engine has loaded. Until then a turn fails as
 * `engine_not_ready`, and the addon and the desktop show the agent loading.
 */
export class EngineReady extends Context.Service<EngineReady, Latch.Latch>()(
  '@wisp/server/turns/EngineReady',
) {}

/** An engine that has not loaded yet. */
export const layer = Layer.effect(EngineReady, Latch.make());
