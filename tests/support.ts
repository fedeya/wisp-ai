import { Schema } from 'effect';
import { assert } from 'vitest';

/** The value, failing the test when it is missing; narrows what `!` would only assert. */
export function defined<T>(value: T | null | undefined, message = 'Expected a value'): T {
  assert(value !== null && value !== undefined, message);
  return value;
}

/** The fields of a workspace's `package.json` that these tests read. */
export const PackageManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
);
