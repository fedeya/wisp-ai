// @effect-migrated
import { Effect, Schema, SchemaGetter, SchemaTransformation } from 'effect';

// Building blocks for tool inputs. Defaults and optional keys apply to a
// missing key only, so the model's JSON Schema shows no `null`.

/** A whole number above zero. */
export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

/** A whole number from `minimum` to `maximum`. */
export const IntBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

/** A finite number from `minimum` to `maximum`. */
export const NumberBetween = (minimum: number, maximum: number) =>
  Schema.Finite.check(Schema.isBetween({ minimum, maximum }));

/**
 * A string of `minLength` to `maxLength` UTF-16 units, without trimming. The
 * model sees `minLength` in those units, as the check counts them, where Effect
 * writes the fewest code points that many units can hold.
 */
export const LimitedString = (minLength: number, maxLength: number) =>
  Schema.String.check(
    Schema.isMinLength(minLength, { toJsonSchema: () => ({ minLength }) }),
    Schema.isMaxLength(maxLength),
  );

/**
 * `schema` with `value()` when its key is missing, shown to the model as its
 * default. Each decode gets its own value, so a decoded default is never shared.
 */
export const withDefault = <S extends Schema.Top & { readonly Rebuild: S }>(
  schema: S,
  value: () => NoInfer<S['Encoded']>,
) => Schema.withDecodingDefaultKey<S>(Effect.sync(value))(schema.annotate({ default: value() }));

/** Fails with `message` unless `holds`. */
export const refine = <T>(holds: (input: T) => boolean, message: string) =>
  Schema.makeFilter<T>((input) => holds(input) || message);

const withoutOwnProto = <R extends object>(record: R): R => {
  // Spread copies an own `__proto__` as a plain key, which `deleteProperty` removes.
  const copy = { ...record };
  Reflect.deleteProperty(copy, '__proto__');
  return copy;
};

/**
 * An object of `value`s under any keys. An own `__proto__` key is dropped, so
 * the decoded record has none.
 */
export const StringRecord = <V extends Schema.Top>(value: V) =>
  Schema.Record(Schema.String, value).pipe(
    Schema.decode({
      decode: SchemaGetter.transform(withoutOwnProto),
      encode: SchemaGetter.passthrough(),
    }),
  );

/** Any key but `__proto__`, as the pattern Effect writes for the record's values says. */
const AnyKeyButProto = Schema.String.check(
  Schema.makeFilter((name: string) => name !== '__proto__', {
    toJsonSchema: () => ({ pattern: '^(?!__proto__$)' }),
  }),
);

/**
 * An object of `value`s whose keys all satisfy `key`. Another key fails the
 * record, as it fails `RecordOf`'s, where `Schema.Record` would drop it. The
 * model sees the key's JSON Schema as `propertyNames`. An own `__proto__` key
 * is dropped without being read, as a key the record does not have, which its
 * decode options may reject instead.
 */
export const KeyedRecord = <V extends Schema.Top>(key: Schema.Codec<string>, value: V) => {
  const isKey = Schema.is(key);
  const propertyNames = Schema.toJsonSchemaDocument(key).schema;
  return Schema.Record(AnyKeyButProto, value).check(
    Schema.makeFilter(
      (record) =>
        Object.keys(record)
          .filter((name) => !isKey(name))
          .map((name) => ({ path: [name], issue: 'Invalid key in record' })),
      { toJsonSchema: () => ({ propertyNames }) },
    ),
  );
};

/** Any object, read as no arguments. */
export const NoArgs = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.Never),
    SchemaTransformation.transform({ decode: () => ({}), encode: (args) => args }),
  ),
);

/** Only an object without keys, whatever the decode options. */
export const NoArgsStrict = Schema.Record(Schema.String, Schema.Never);
