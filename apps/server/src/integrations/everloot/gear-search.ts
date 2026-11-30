// @effect-migrated
import { Array as Arr, Effect, Predicate, Schema } from 'effect';
import {
  typelessArmorSlots,
  type gearSearchInspectionSchema,
} from '@wisp/agent/contract/game-inspection';
import type { Everloot } from '@wisp/agent/mcp';
import type { GameInspection, InspectionResult } from '@wisp/agent/contract/game';

// Everloot lists at most 100 items per call; one call per quality keeps every
// slot/type listing checked so far (all under 100 per quality) complete.
const PAGE = 100;

export type GearSearch = typeof gearSearchInspectionSchema.Type;

/** Everloot could not list a category the search asked for. */
export class GearCatalogUnavailable extends Schema.TaggedError<GearCatalogUnavailable>()(
  'GearCatalogUnavailable',
  { cause: Schema.Defect() },
) {
  override get message() {
    return 'Everloot item catalog could not list this category';
  }
}

interface Category {
  class: string;
  subclass: string;
  slot?: string;
}
export function gearCategory(search: GearSearch): Category {
  if (search.kind === 'search_armor') {
    const { slot, armorType } = search.args;
    // The input requires an armor type for every other slot.
    if (typelessArmorSlots.includes(slot) || armorType === undefined) {
      // Cloaks are cloth in the game files whatever the wearer's armor type.
      return { class: 'armor', subclass: slot === 'back' ? 'cloth' : 'miscellaneous', slot };
    }
    return { class: 'armor', subclass: armorType, slot };
  }
  const { weaponType } = search.args;
  if (weaponType === 'shields') {
    return { class: 'armor', subclass: 'shields', slot: 'shield' };
  }
  if (weaponType === 'held-in-off-hand') {
    return { class: 'armor', subclass: 'miscellaneous', slot: 'held-in-off-hand' };
  }
  return { class: 'weapons', subclass: weaponType };
}

/** A catalog ID: a positive integer. */
const isItemId = (id: unknown): id is number =>
  Predicate.isNumber(id) && Number.isInteger(id) && id > 0;
const optionalString = (value: unknown) => (Predicate.isString(value) ? value : undefined);

/** One quality's listing of the category, as far as Everloot's answer says. */
const listCategory = <E>(category: Category, quality: string, readEverloot: Everloot.Lookup<E>) =>
  readEverloot('item_categories', { ...category, quality, limit: PAGE }).pipe(
    // However the lookup fails, the search reports the category as unlisted.
    Effect.mapError((cause) => new GearCatalogUnavailable({ cause })),
    Effect.catchDefect((cause) => Effect.fail(new GearCatalogUnavailable({ cause }))),
    Effect.map((content) => {
      const itemIds = Arr.isArray(content.items)
        ? content.items.flatMap((item) =>
            Predicate.hasProperty(item, 'itemId') && isItemId(item.itemId) ? [item.itemId] : [],
          )
        : [];
      return {
        quality,
        itemIds,
        total:
          Predicate.isNumber(content.total) && Number.isInteger(content.total)
            ? content.total
            : itemIds.length,
        build: optionalString(content.build),
        label: optionalString(content.label),
        credit: optionalString(content.credit),
      };
    }),
  );

/** The game's reading of catalog candidates. */
export type ReadCandidates<E, R> = (
  inspection: Extract<GameInspection, { kind: 'gear_candidates' }>,
) => Effect.Effect<InspectionResult<'gear_candidates'>, E, R>;

/**
 * Lists real catalog IDs for the requested category, then lets the game read,
 * filter by level and compare them. Choosing among the results is the agent's.
 */
export const searchGear = Effect.fnUntraced(function* <E, R, L>(
  search: GearSearch,
  readGame: ReadCandidates<E, R>,
  readEverloot: Everloot.Lookup<L>,
): Effect.fn.Return<
  InspectionResult<'search_armor' | 'search_weapons'>,
  E | GearCatalogUnavailable,
  R
> {
  const category = gearCategory(search);
  const qualities = [...new Set(search.args.quality)];
  const pages = yield* Effect.forEach(
    qualities,
    (quality) => listCategory(category, quality, readEverloot),
    { concurrency: 'unbounded' },
  );
  const itemIds = [...new Set(pages.flatMap((page) => page.itemIds))];
  const first = pages.find((page) => page.build);
  const catalog = {
    source: 'Everloot item_categories',
    label: first?.label,
    build: first?.build,
    credit: first?.credit,
    url: 'https://everloot.app/database/items',
    category,
    listed: itemIds.length,
    byQuality: Object.fromEntries(
      pages.map((page) => [page.quality, { total: page.total, listed: page.itemIds.length }]),
    ),
    incomplete: pages.some((page) => page.total > page.itemIds.length),
  };
  if (!itemIds.length) {
    return { status: 'available', catalog, data: { items: [], counts: { requested: 0 } } };
  }
  const reading = yield* readGame({
    kind: 'gear_candidates',
    args: {
      itemIds,
      minRequiredLevel: search.args.minRequiredLevel,
      maxRequiredLevel: search.args.maxRequiredLevel,
    },
  });
  return { ...reading, catalog };
});
