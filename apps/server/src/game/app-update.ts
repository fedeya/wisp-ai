// @effect-migrated
import { Context, Layer, Ref } from 'effect';

/**
 * The newer app version the desktop last reported, or null for none. The
 * addon announces it; the desktop reports it again after a restart.
 */
export class AppUpdate extends Context.Service<AppUpdate, Ref.Ref<string | null>>()(
  '@wisp/server/game/AppUpdate',
) {}

/** No update reported yet. */
export const layer = Layer.effect(AppUpdate, Ref.make<string | null>(null));
