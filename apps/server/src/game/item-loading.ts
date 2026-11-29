// @effect-migrated
import { Effect, Predicate, Schedule } from 'effect';
import type { GameInspection } from '@wisp/agent/contract/game';

// The addon asks the client to load uncached items and answers "loading" at
// once. Retrying here costs one addon round trip instead of a model step: up
// to three more reads, 400, 800 and 1600 ms apart.
const retryDelays = Schedule.max([Schedule.exponential('400 millis'), Schedule.recurs(3)]);

/** Where a reading nests the items it reports. */
const nested = ['data', 'candidates', 'item', 'comparisons', 'equipped'] as const;

/** Whether the reading reports an item the client is still loading, at any depth. */
const loading = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some(loading);
  }
  if (!Predicate.isObject(value)) {
    return false;
  }
  return value.status === 'loading' || nested.some((key) => loading(value[key]));
};

/** Whether the inspection reads items, so it waits for the client's item cache. */
export const retriesItemLoading = (inspection: GameInspection) =>
  inspection.kind === 'compare_items' ||
  inspection.kind === 'gear_candidates' ||
  (inspection.kind === 'reference' && inspection.args.kind === 'item');

/** Reads again while the reading reports items still loading, and returns the latest one. */
export const readLoadedItems = <E, R>(read: Effect.Effect<unknown, E, R>) =>
  read.pipe(Effect.repeat({ schedule: retryDelays, while: loading }));
