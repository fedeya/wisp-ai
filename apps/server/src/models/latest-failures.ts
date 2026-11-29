// @effect-migrated
import { Context, Layer } from 'effect';
import { ModelFailures } from './model-failures.ts';

/**
 * The latest model failure of each session: the in-process agent's model
 * requests record it, and the turn runner reads it to say why a turn failed.
 */
export class LatestFailures extends Context.Service<LatestFailures, ModelFailures>()(
  '@wisp/server/models/LatestFailures',
) {}

/** No failure recorded yet. */
export const layer = Layer.sync(LatestFailures, () => new ModelFailures());
