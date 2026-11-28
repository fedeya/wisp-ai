// @effect-migrated
// Reusable downlink state messages. Paths use JSON/JavaScript's zero-based indexes.
import { Predicate, Result, Schema } from 'effect';
import { deflateSync } from 'node:zlib';
import { MAX_DECODED_BYTES, MAX_ENCODED_BYTES } from './mailbox.ts';

export { parseDownlinkAck, type DownlinkAck } from './protocol.ts';

/** A downlink state, envelope or patch that cannot be prepared or applied. */
export class DownlinkError extends Schema.TaggedError<DownlinkError>()('DownlinkError', {
  message: Schema.String,
}) {}

const failure = (message: string) => Result.fail(new DownlinkError({ message }));

export const MAX_PATCH_OPERATIONS = 4096;
export const MAX_STATE_DEPTH = 32;
type Json = Schema.MutableJson;
/** A complete downlink state: a JSON object with a positive revision. */
type State = { [key: string]: Json; rev: number };
export type StatePath = (string | number)[];
export type StateOperation =
  | ['s', StatePath, Json]
  | ['d', StatePath]
  | ['l', StatePath, number]
  | ['a', StatePath, string];
export type DownlinkEnvelope =
  | { r: number; s: { [key: string]: Json } }
  | { r: number; b: number; p: StateOperation[] };
const unsafe = new Set(['__proto__', 'constructor', 'prototype']);
const own = (value: object, key: string | number) => Object.hasOwn(value, key);
const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);
const isJsonObject = (value: Json): value is Schema.MutableJsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const revision = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;
const unsigned = (value: unknown, maximum: number): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= maximum;

/** Fails with `message` when the input did not decode. */
const decodeOr = <A>(decoded: Result.Result<A, unknown>, message: string) =>
  Result.mapError(decoded, () => new DownlinkError({ message }));

/** Checks that a value is JSON data that the addon can hold. */
function validateJson(value: unknown, depth = 0): Result.Result<void, DownlinkError> {
  if (depth > MAX_STATE_DEPTH) {
    return failure('Downlink state is nested too deeply');
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return Result.void;
  }
  if (isList(value)) {
    for (let index = 0; index < value.length; index++) {
      if (!own(value, index)) {
        return failure('Sparse downlink arrays are invalid');
      }
      const item = validateJson(value[index], depth + 1);
      if (Result.isFailure(item)) return item;
    }
    return Result.void;
  }
  if (Predicate.isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (unsafe.has(key)) {
        return failure('Unsafe downlink state key');
      }
      const field = validateJson(child, depth + 1);
      if (Result.isFailure(field)) return field;
    }
    return Result.void;
  }
  return failure('Downlink state must be JSON data');
}

function state(value: Json): Result.Result<State, DownlinkError> {
  if (!isJsonObject(value) || !revision(value.rev)) {
    return failure('Downlink state needs a positive revision');
  }
  const rev = value.rev;
  return Result.map(validateJson(value), () => ({ ...value, rev }));
}

const parseJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.MutableJson));

// JSON.stringify throws on a BigInt, a cycle or a throwing toJSON.
const stringify = (value: unknown) =>
  Result.try({
    try: () => JSON.stringify(value),
    catch: (cause) =>
      new DownlinkError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });

/** `value` as JSON.stringify writes it and JSON.parse reads it back. */
const jsonCopy = (value: unknown) =>
  Result.flatMap(stringify(value), (json) =>
    decodeOr(parseJson(json), 'Downlink state must be JSON data'),
  );

// Normalize producer objects exactly as the existing bulk JSON publication does.
function normalize(value: unknown): Result.Result<State, DownlinkError> {
  return Result.gen(function* () {
    const json = yield* stringify(value);
    if (json === undefined || Buffer.byteLength(json) > MAX_DECODED_BYTES) {
      return yield* failure('Downlink state exceeds decoded limit');
    }
    return yield* state(yield* decodeOr(parseJson(json), 'Downlink state must be JSON data'));
  });
}

/**
 * Appends the operations that turn `before` into `after`. Returns false when
 * the patch would need more than MAX_PATCH_OPERATIONS operations.
 */
function diff(before: Json, after: Json, path: StatePath, operations: StateOperation[]): boolean {
  if (before === after) {
    return true;
  }
  const add = (operation: StateOperation) => {
    if (operations.length >= MAX_PATCH_OPERATIONS) {
      return false;
    }
    operations.push(operation);
    return true;
  };
  if (Array.isArray(before) && Array.isArray(after)) {
    for (const [index, value] of after.entries()) {
      const next = [...path, index];
      // JSON arrays are dense, so only an index past the end of `before` reads as undefined.
      const previous = before[index];
      const fits =
        previous === undefined ? add(['s', next, value]) : diff(previous, value, next, operations);
      if (!fits) {
        return false;
      }
    }
    return after.length < before.length ? add(['l', path, after.length]) : true;
  }
  if (isJsonObject(before) && isJsonObject(after)) {
    for (const key of Object.keys(before)) {
      if (!own(after, key) && !add(['d', [...path, key]])) {
        return false;
      }
    }
    for (const [key, child] of Object.entries(after)) {
      // JSON holds no undefined values, so only a field `before` lacks reads as undefined.
      const previous = own(before, key) ? before[key] : undefined;
      const next = [...path, key];
      const fits =
        previous === undefined ? add(['s', next, child]) : diff(previous, child, next, operations);
      if (!fits) {
        return false;
      }
    }
    return true;
  }
  if (
    path.length &&
    typeof before === 'string' &&
    typeof after === 'string' &&
    after.startsWith(before)
  ) {
    return add(['a', path, after.slice(before.length)]);
  }
  return add(['s', path, after]);
}

function encode(envelope: DownlinkEnvelope) {
  const json = JSON.stringify(envelope);
  if (Buffer.byteLength(json) > MAX_DECODED_BYTES) {
    return null;
  }
  const bytes = deflateSync(json);
  return bytes.length <= MAX_ENCODED_BYTES ? bytes : null;
}

export function prepareDownlink(snapshot: unknown, base?: unknown) {
  return Result.gen(function* () {
    const next = yield* normalize(snapshot);
    const r = next.rev;
    let body = encode({ r, s: next });
    let full = true;
    if (base !== undefined) {
      const previous = yield* normalize(base);
      const operations: StateOperation[] = [];
      // An overly complex delta is optional; the complete state is canonical.
      if (previous.rev < r && diff(previous, next, [], operations)) {
        const patch = encode({ r, b: previous.rev, p: operations });
        if (patch && (!body || patch.length < body.length)) {
          body = patch;
          full = false;
        }
      }
    }
    if (!body) {
      return yield* failure('Downlink message exceeds transport limits');
    }
    return { revision: r, body, full };
  });
}

const Revision = Schema.Int.check(Schema.isGreaterThan(0));
const decodeRevised = Schema.decodeUnknownResult(Schema.Struct({ r: Revision }));
const decodeComplete = Schema.decodeUnknownResult(
  Schema.Struct({ r: Revision, s: Schema.Unknown }),
  { onExcessProperty: 'error' },
);
const decodePatch = Schema.decodeUnknownResult(
  Schema.Struct({
    r: Revision,
    b: Revision,
    p: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(MAX_PATCH_OPERATIONS)),
  }),
  { onExcessProperty: 'error' },
);
const decodeOperation = Schema.decodeUnknownResult(
  Schema.TupleWithRest(Schema.Tuple([Schema.Literals(['s', 'd', 'l', 'a'])]), [Schema.Unknown]),
);
const decodePath = Schema.decodeUnknownResult(
  Schema.Array(
    Schema.Union([
      Schema.String.check(Schema.makeFilter((part: string) => !unsafe.has(part))),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_DECODED_BYTES })),
    ]),
  ).check(Schema.isMaxLength(MAX_STATE_DEPTH)),
);

/**
 * A patch operation whose kind, path and argument count are checked, and a
 * replacement's value is JSON data. The other values are checked as they apply.
 */
type Operation =
  | { kind: 'd'; path: StatePath }
  | { kind: 's' | 'l' | 'a'; path: StatePath; value: unknown };

function operation(entry: unknown): Result.Result<Operation, DownlinkError> {
  return Result.gen(function* () {
    const decoded = yield* decodeOr(decodeOperation(entry), 'Invalid downlink operation');
    const [kind, location, value] = decoded;
    const path = [...(yield* decodeOr(decodePath(location), 'Invalid downlink path'))];
    if (decoded.length !== (kind === 'd' ? 2 : 3)) {
      return yield* failure('Invalid downlink operation arguments');
    }
    if (kind === 'd') {
      return { kind, path };
    }
    if (kind === 's') {
      yield* validateJson(value);
    }
    return { kind, path, value };
  });
}

function child(container: Json, key: string | number): Result.Result<Json, DownlinkError> {
  // JSON holds no undefined values, so only a missing element or field reads as undefined.
  const value =
    Array.isArray(container) && typeof key === 'number'
      ? container[key]
      : isJsonObject(container) && typeof key === 'string' && own(container, key)
        ? container[key]
        : undefined;
  return value === undefined ? failure('Downlink path does not exist') : Result.succeed(value);
}

function walk(root: Json, path: StatePath): Result.Result<Json, DownlinkError> {
  let current = root;
  for (const key of path) {
    const next = child(current, key);
    if (Result.isFailure(next)) return next;
    current = next.success;
  }
  return Result.succeed(current);
}

/**
 * Applies one operation to the state under construction and returns its new
 * root. Containers are edited in place; replacement values are copies, so the
 * state never shares objects with the envelope.
 */
function apply(root: Json, operation: Operation): Result.Result<Json, DownlinkError> {
  return Result.gen(function* () {
    const { path } = operation;
    // The last path part, absent only for the root path.
    const key = path.at(-1);
    if (operation.kind === 'l') {
      const target = yield* walk(root, path);
      if (!Array.isArray(target) || !unsigned(operation.value, target.length)) {
        return yield* failure('Invalid downlink array truncation');
      }
      target.length = operation.value;
      return root;
    }
    if (key === undefined) {
      if (operation.kind !== 's') {
        return yield* failure('Cannot delete downlink root');
      }
      return yield* jsonCopy(operation.value);
    }
    const container = yield* walk(root, path.slice(0, -1));
    let assignment: unknown;
    if (operation.kind === 'a') {
      const previous = yield* child(container, key);
      if (typeof previous !== 'string' || typeof operation.value !== 'string') {
        return yield* failure('Invalid downlink string append');
      }
      assignment = previous + operation.value;
    } else if (operation.kind === 's') {
      assignment = operation.value;
    }
    if (Array.isArray(container)) {
      if (operation.kind === 'd' || typeof key !== 'number' || key > container.length) {
        return yield* failure('Invalid downlink array assignment');
      }
      container[key] = yield* jsonCopy(assignment);
    } else if (isJsonObject(container) && typeof key === 'string') {
      if (operation.kind === 'd') {
        if (!own(container, key)) {
          return yield* failure('Cannot delete missing downlink field');
        }
        delete container[key];
      } else {
        container[key] = yield* jsonCopy(assignment);
      }
    } else {
      return yield* failure('Invalid downlink assignment container');
    }
    return root;
  });
}

export function applyDownlink(
  envelope: unknown,
  base?: unknown,
): Result.Result<State, DownlinkError> {
  return Result.gen(function* () {
    const { r } = yield* decodeOr(decodeRevised(envelope), 'Invalid downlink envelope');
    let result: State;
    if (Predicate.isObject(envelope) && own(envelope, 's')) {
      const complete = yield* decodeOr(
        decodeComplete(envelope),
        'Invalid complete downlink envelope',
      );
      result = yield* normalize(complete.s);
    } else {
      const patch = yield* decodeOr(decodePatch(envelope), 'Invalid downlink patch envelope');
      if (r <= patch.b) {
        return yield* failure('Invalid downlink patch envelope');
      }
      result = yield* normalize(base);
      if (result.rev !== patch.b) {
        return yield* failure('Downlink patch requires a different base revision');
      }
      let root: Json = result;
      for (const entry of patch.p) {
        root = yield* apply(root, yield* operation(entry));
      }
      // Bound the completed state too: many individually small assignments can grow it.
      result = yield* normalize(root);
    }
    if (result.rev !== r) {
      return yield* failure('Downlink revision does not match completed state');
    }
    return result;
  });
}
