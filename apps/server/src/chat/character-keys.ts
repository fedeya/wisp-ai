// @effect-migrated
import { and, eq, like } from 'drizzle-orm';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { adoptableKeys, characterName, type CharacterName } from '@wisp/protocol/character-key';
import { SqlDatabase, type SqlOrm } from '@wisp/db/sql-database';
import { chats, memoryScopes, metadata, panels, routineRuns, routines } from '@wisp/db/schema';
import { adoptMemoryOwner } from '../memory/repo.ts';
import type { CharacterProfile } from './context.ts';

const storedKeys = Effect.fnUntraced(function* (db: SqlOrm) {
  const chatKeys = yield* db.selectDistinct({ key: chats.characterKey }).from(chats);
  const routineKeys = yield* db.selectDistinct({ key: routines.characterKey }).from(routines);
  const runKeys = yield* db.selectDistinct({ key: routineRuns.characterKey }).from(routineRuns);
  const panelKeys = yield* db.selectDistinct({ key: panels.characterKey }).from(panels);
  const memoryKeys = yield* db
    .select({ key: memoryScopes.owner })
    .from(memoryScopes)
    .where(eq(memoryScopes.slot, 'character'));
  return new Set(
    [...chatKeys, ...routineKeys, ...runKeys, ...panelKeys, ...memoryKeys].map(({ key }) => key),
  );
});

// The table's check keeps every panel's content a JSON object.
const decodePanelContent = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * Move everything stored under this character's pre-GUID keys (see
 * `adoptableKeys`) to its GUID `key`. `extra` adds keys only held in memory,
 * such as unsaved chats. Where a routine, panel or memory entry already exists
 * under `key`, the GUID one wins and the older copy is dropped.
 * Returns the keys that were merged.
 */
export const adoptCharacterKey = Effect.fn('CharacterKeys.adopt')(function* (
  db: SqlOrm,
  key: string,
  character: { game: string; name: string },
  extra: Iterable<string | undefined> = [],
) {
  const merged = adoptableKeys([...(yield* storedKeys(db)), ...extra], character);
  for (const from of merged) {
    yield* db.update(chats).set({ characterKey: key }).where(eq(chats.characterKey, from));
    yield* db
      .update(routineRuns)
      .set({ characterKey: key })
      .where(eq(routineRuns.characterKey, from));
    for (const table of [routines, panels]) {
      const taken = new Set(
        (yield* db.select({ id: table.id }).from(table).where(eq(table.characterKey, key))).map(
          (row) => row.id,
        ),
      );
      for (const { id, content } of yield* db
        .select({ id: table.id, content: table.content })
        .from(table)
        .where(eq(table.characterKey, from))) {
        const row = and(eq(table.characterKey, from), eq(table.id, id));
        if (taken.has(id)) {
          yield* db.delete(table).where(row);
        } else {
          // Panels remember the key they came from, so the addon can move
          // their saved layout from exactly that key.
          const moved =
            table === panels
              ? {
                  content: JSON.stringify({
                    ...(yield* decodePanelContent(content)),
                    formerKey: from,
                  }),
                }
              : {};
          yield* db
            .update(table)
            .set({ characterKey: key, ...moved })
            .where(row);
        }
      }
    }
    yield* adoptMemoryOwner(db, from, key);
  }
  return merged;
});

// GUID keys carry no name, so the bridge keeps the latest one for labels.
const namePrefix = 'character-name:';
const decodeStoredName = Schema.decodeOption(Schema.fromJsonString(characterName));
export function saveCharacterName(db: SqlOrm, key: string, name: CharacterName) {
  const value = JSON.stringify({ name: name.name, realm: name.realm });
  return db
    .insert(metadata)
    .values({ key: namePrefix + key, value })
    .onConflictDoUpdate({ target: metadata.key, set: { value } });
}

/** Reading or moving the saved character keys failed. */
export class CharacterKeysError extends Schema.TaggedError<CharacterKeysError>()(
  'CharacterKeysError',
  { cause: Schema.Defect() },
) {}

/** The characters' saved names, and the move of a character's data to its GUID key. */
export class CharacterKeys extends Context.Service<
  CharacterKeys,
  {
    /**
     * Saves the character's name and moves what is stored under its pre-GUID
     * keys to its key, in one transaction. `heldKeys` are the keys only held
     * in memory, read inside it. Returns the keys that were merged.
     */
    readonly adopt: (
      character: CharacterProfile,
      heldKeys: Effect.Effect<Iterable<string | undefined>>,
    ) => Effect.Effect<string[], CharacterKeysError>;
    /** The latest name saved for each GUID key. */
    readonly names: Effect.Effect<Record<string, CharacterName>, CharacterKeysError>;
  }
>()('@wisp/server/chat/CharacterKeys') {}

const failed = (cause: unknown) => new CharacterKeysError({ cause });

export const layer = Layer.effect(
  CharacterKeys,
  Effect.gen(function* () {
    const { db } = yield* SqlDatabase;
    return CharacterKeys.of({
      adopt: Effect.fn('CharacterKeys.adoptCharacter')(function* (character, heldKeys) {
        return yield* db.$client
          .withTransaction(
            Effect.gen(function* () {
              yield* saveCharacterName(db, character.key, character);
              return yield* adoptCharacterKey(db, character.key, character, yield* heldKeys);
            }),
          )
          .pipe(Effect.mapError(failed));
      }),
      names: db
        .select()
        .from(metadata)
        .where(like(metadata.key, namePrefix + '%'))
        .pipe(
          Effect.map((rows) =>
            Object.fromEntries(
              rows.flatMap((row): [string, CharacterName][] =>
                // A damaged row only loses its label, never the whole desktop status.
                Option.match(decodeStoredName(row.value), {
                  onNone: () => [],
                  onSome: (name) => [[row.key.slice(namePrefix.length), name]],
                }),
              ),
            ),
          ),
          Effect.mapError(failed),
        ),
    });
  }),
);
