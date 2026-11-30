// @effect-migrated
import { Context, Layer, SubscriptionRef } from 'effect';

/**
 * The newer app version the desktop last reported, or null for none. The
 * addon announces it; the desktop reports it again after a restart. Each
 * report is a change, even one that repeats the last.
 */
export class AppUpdate extends Context.Service<
  AppUpdate,
  SubscriptionRef.SubscriptionRef<string | null>
>()('@wisp/server/game/AppUpdate') {}

/** No update reported yet. */
export const layer = Layer.effect(AppUpdate, SubscriptionRef.make<string | null>(null));
