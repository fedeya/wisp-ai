// @effect-migrated
import { Effect, Option, Predicate, Schema } from 'effect';
import { safeErrorMessage } from '#/platform/errors';

/** A field read as absent when it does not decode. */
const lenient = <S extends Schema.Top>(schema: S) =>
  Schema.optional(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

/** How ChatGPT says why it refused a request: `{error: {message}}`, or a subscription's `{detail}`. */
const Refusal = Schema.Struct({
  error: lenient(Schema.Struct({ message: Schema.optional(Schema.Unknown) })),
  detail: Schema.optional(Schema.Unknown),
});
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Refusal));

/**
 * The reason a failed ChatGPT response's body gives, redacted: its
 * `error.message`, else its `detail`, when that is text.
 */
export const refusalReason = (body: string): Option.Option<string> =>
  Option.flatMap(decodeRefusal(body), (refusal) => {
    const reason = refusal.error?.message ?? refusal.detail;
    return Predicate.isString(reason) ? Option.some(safeErrorMessage(reason)) : Option.none();
  });
