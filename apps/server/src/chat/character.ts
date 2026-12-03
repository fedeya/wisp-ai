// @effect-migrated
import { Option, Predicate, Schema } from 'effect';

/** The character section of an addon reading, as far as its identity goes. */
const CharacterReading = Schema.Struct({
  sections: Schema.Struct({
    character: Schema.Struct({
      status: Schema.Literal('available'),
      data: Schema.Struct({
        name: Schema.String.check(Schema.isMinLength(1)),
        // WoW Forever has no realms, so the client reports an empty one.
        realm: Schema.String,
        game: Schema.optional(Schema.Unknown),
        guid: Schema.optional(Schema.Unknown),
      }),
    }),
  }),
});
const decodeCharacterReading = Schema.decodeUnknownOption(CharacterReading);

export interface CharacterProfile {
  /** `[game, guid]`, or `[game, realm, name]` from an addon that sends no GUID. */
  key: string;
  game: string;
  realm: string;
  name: string;
  guid?: string;
}
export function characterProfile(value: unknown): CharacterProfile | undefined {
  const reading = decodeCharacterReading(value);
  if (Option.isNone(reading)) {
    return;
  }
  const data = reading.value.sections.character.data;
  const game = Predicate.isString(data.game) && data.game ? data.game : 'WoW Forever';
  const guid = Predicate.isString(data.guid) && data.guid ? data.guid : undefined;
  const key = JSON.stringify(guid ? [game, guid] : [game, data.realm, data.name]);
  return { key, game, realm: data.realm, name: data.name, ...(guid ? { guid } : {}) };
}
export function characterIdentity(value: unknown): string | undefined {
  return characterProfile(value)?.key;
}
