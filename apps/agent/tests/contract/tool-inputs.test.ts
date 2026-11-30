import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit, Schema } from 'effect';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import {
  auctionInput,
  gearCandidatesInput,
  inspectionParseOptions,
  inspectionSchema,
  objectLocationsInput,
  trainingInput,
} from '../../src/contract/game-inspection.ts';
import {
  KeyedRecord,
  LimitedString,
  NoArgs,
  NoArgsStrict,
  NumberBetween,
  StringRecord,
  withDefault,
} from '../../src/contract/tool-inputs.ts';
import { effectToolInput } from '../../src/tools/tool.ts';
import type { GameInspection } from '../../src/contract/game-inspection-results.ts';

// Where zod and Schema differ by default, the contracts keep zod's behavior.

const inspect = (kind: GameInspection['kind'], args: unknown) =>
  Schema.decodeUnknownExit(inspectionSchema)({ kind, args }, inspectionParseOptions(kind));
const decoded = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.match(exit, { onSuccess: (value) => value, onFailure: () => undefined });

describe('inspection arguments', () => {
  it('drop unknown keys where zod used an object and reject them where it used a strict one', () => {
    expect(decoded(inspect('auctions', { itemId: 1, page: 2 }))).toEqual({
      kind: 'auctions',
      args: { itemId: 1, limit: 20 },
    });
    expect(Exit.isFailure(inspect('flight_paths', { origin: 'Goldshire', page: 2 }))).toBe(true);
  });

  it('read no arguments from an object, as zod did', () => {
    expect(decoded(inspect('target', { unit: 'focus' }))).toEqual({ kind: 'target', args: {} });
    for (const args of [[], 'target', 1, null]) {
      expect(Exit.isFailure(inspect('target', args)), JSON.stringify(args)).toBe(true);
    }
    expect(Exit.isSuccess(Schema.decodeUnknownExit(NoArgsStrict)({}))).toBe(true);
    expect(Exit.isFailure(Schema.decodeUnknownExit(NoArgsStrict)({ itemId: 1 }))).toBe(true);
    expect(Exit.isFailure(Schema.decodeUnknownExit(NoArgs)([]))).toBe(true);
  });

  it('take a fresh copy of an array default for every decode', () => {
    const first = Schema.decodeUnknownSync(inspectionSchema)({ kind: 'map', args: {} });
    const second = Schema.decodeUnknownSync(inspectionSchema)({ kind: 'map', args: {} });
    expect(first).toEqual({ kind: 'map', args: { mapIds: [] } });
    expect(first.args).not.toBe(second.args);
    expect('mapIds' in first.args && 'mapIds' in second.args).toBe(true);
  });

  it('reject an explicit undefined in a model input, which JSON cannot carry', () => {
    const decode = Schema.decodeUnknownExit(auctionInput);
    expect(Exit.isFailure(decode({ limit: undefined }))).toBe(true);
    expect(Exit.isFailure(decode({ itemId: undefined }))).toBe(true);
    expect(decoded(decode({}))).toEqual({ limit: 20 });
  });

  it('take an explicit undefined where only Wisp builds the input', () => {
    const decode = Schema.decodeUnknownExit(gearCandidatesInput);
    expect(decoded(decode({ itemIds: [1], minRequiredLevel: undefined }))).toEqual({
      itemIds: [1],
      minRequiredLevel: undefined,
    });
  });
});

describe('a bounded number', () => {
  it('takes any finite number in range, as zod’s z.number().min().max()', () => {
    const decode = Schema.decodeUnknownExit(NumberBetween(0, 100));
    for (const input of [0, 51.9, 100]) {
      expect(decoded(decode(input))).toBe(input);
    }
    for (const input of [-0.1, 100.1, Number.NaN, Number.POSITIVE_INFINITY, '50', null]) {
      expect(Exit.isFailure(decode(input)), String(input)).toBe(true);
    }
  });
});

// The model reads each tool's input as Effect writes its JSON Schema: no
// keyword is rewritten into another library's layout.
const modelSchema = (schema: Parameters<typeof effectToolInput>[0], parseOptions = {}) =>
  effectToolInput(schema, { parseOptions })['~standard'].jsonSchema.input({
    target: 'draft-2020-12',
  });

describe('a union tagged by a literal', () => {
  const union = Schema.Union([
    Schema.Struct({ operation: Schema.Literal('preview'), id: LimitedString(1, 400) }),
    Schema.Struct({ operation: Schema.Literal('apply'), transactionId: LimitedString(1, 100) }),
  ]);

  it('decodes the member its literal names, and nothing else', () => {
    const decode = Schema.decodeUnknownExit(union);
    expect(decoded(decode({ operation: 'apply', transactionId: 't1' }))).toEqual({
      operation: 'apply',
      transactionId: 't1',
    });
    for (const input of [
      { operation: 'execute', id: 'x' },
      { operation: 'apply', id: 'x' },
      { operation: 'apply', transactionId: '' },
      { transactionId: 't1' },
    ]) {
      expect(Exit.isFailure(decode(input)), JSON.stringify(input)).toBe(true);
    }
  });

  it('shows the model anyOf and one-value enums, as Effect writes them', () => {
    expect(modelSchema(union)).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      anyOf: [
        {
          type: 'object',
          properties: {
            operation: { type: 'string', enum: ['preview'] },
            id: { type: 'string', minLength: 1, maxLength: 400 },
          },
          required: ['operation', 'id'],
          additionalProperties: true,
        },
        {
          type: 'object',
          properties: {
            operation: { type: 'string', enum: ['apply'] },
            transactionId: { type: 'string', minLength: 1, maxLength: 100 },
          },
          required: ['operation', 'transactionId'],
          additionalProperties: true,
        },
      ],
    });
  });
});

describe('an object without properties', () => {
  it('shows the model no properties, and closes a strict one', () => {
    expect(modelSchema(NoArgs)).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
    });
    expect(modelSchema(NoArgsStrict, rejectUnknownKeys)).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
    });
  });
});

describe('a string record', () => {
  it('takes any object of its values, and nothing else', () => {
    const decode = Schema.decodeUnknownExit(StringRecord(Schema.Unknown));
    for (const input of [{}, { raid: { parties: [] } }, { '': null }]) {
      expect(decoded(decode(input, rejectUnknownKeys))).toEqual(input);
    }
    for (const input of [[], [{ raid: {} }], null, 'raid', 1]) {
      expect(Exit.isFailure(decode(input)), JSON.stringify(input)).toBe(true);
    }
    expect(Exit.isFailure(Schema.decodeUnknownExit(StringRecord(Schema.Finite))({ a: '1' }))).toBe(
      true,
    );
  });

  it('drops an own __proto__ key and keeps the rest', () => {
    const input: unknown = JSON.parse('{"__proto__":{"polluted":true},"raid":{"parties":[]}}');
    const decode = Schema.decodeUnknownExit(StringRecord(Schema.Unknown));
    // Dropped under any parse options, not rejected as an excess key.
    for (const options of [undefined, rejectUnknownKeys]) {
      const value = decoded(decode(input, options));
      expect(Object.keys(value ?? {})).toEqual(['raid']);
      expect(Object.hasOwn(value ?? {}, '__proto__')).toBe(false);
      expect(value).toEqual({ raid: { parties: [] } });
    }
    // Inside a tool input, and a record that holds only that key reads as empty.
    const nested = Schema.decodeUnknownExit(
      Schema.Struct({ request: StringRecord(Schema.Unknown) }),
    );
    const only: unknown = JSON.parse('{"__proto__":1}');
    const request = decoded(nested({ request: only }, rejectUnknownKeys));
    expect(Object.keys(request?.request ?? {})).toEqual([]);
    const numbers = Schema.decodeUnknownExit(StringRecord(Schema.Finite));
    expect(decoded(numbers(JSON.parse('{"__proto__":1,"a":1}')))).toEqual({ a: 1 });
    expect(Exit.isFailure(numbers({ a: 'x' }))).toBe(true);
  });

  it('shows the model an object, as Effect writes a record of any key', () => {
    expect(
      modelSchema(Schema.Struct({ request: StringRecord(Schema.Unknown) }), rejectUnknownKeys),
    ).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { request: { type: 'object' } },
      required: ['request'],
      additionalProperties: false,
    });
  });
});

describe('a keyed record', () => {
  const key = Schema.String.check(
    Schema.isPattern(/^[a-z]+$/u),
    Schema.makeFilter((name: string) => name !== 'proto'),
  );
  const record = KeyedRecord(key, Schema.Finite);

  it('rejects a key its key schema rejects', () => {
    const decode = Schema.decodeUnknownExit(record);
    expect(decoded(decode({ a: 1, bc: 2 }))).toEqual({ a: 1, bc: 2 });
    for (const input of [{ A: 1 }, { proto: 1 }, { a: '1' }, [], null]) {
      expect(Exit.isFailure(decode(input)), JSON.stringify(input)).toBe(true);
    }
  });

  it('drops an own __proto__ key without reading it', () => {
    const decode = Schema.decodeUnknownExit(record);
    const value = decoded(decode(JSON.parse('{"__proto__":"not a number","a":1}')));
    expect(value).toEqual({ a: 1 });
    expect(Object.keys(value ?? {})).toEqual(['a']);
  });

  it('shows the model its values under patternProperties and the key’s JSON Schema as propertyNames', () => {
    expect(modelSchema(Schema.Struct({ references: withDefault(record, () => ({})) }))).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        references: {
          type: 'object',
          patternProperties: { '^(?!__proto__$)': { type: 'number' } },
          additionalProperties: true,
          propertyNames: { type: 'string', pattern: '^[a-z]+$' },
          default: {},
        },
      },
      additionalProperties: true,
    });
  });
});

describe('a bounded string', () => {
  it('shows the model its minLength in UTF-16 units, as it counts them', () => {
    expect(JSON.stringify(modelSchema(Schema.Struct({ guid: LimitedString(3, 150) })))).toContain(
      '"guid":{"type":"string","minLength":3,"maxLength":150}',
    );
    const decode = Schema.decodeUnknownExit(LimitedString(3, 150));
    expect(Exit.isSuccess(decode('abc'))).toBe(true);
    expect(Exit.isFailure(decode('ab'))).toBe(true);
  });
});

describe('a tool input', () => {
  // The issues the model reads when its input is invalid.
  const issues = (schema: Parameters<typeof effectToolInput>[0], input: unknown) =>
    Effect.promise(() =>
      Promise.resolve(
        effectToolInput(schema, { parseOptions: rejectUnknownKeys })['~standard'].validate(input),
      ),
    ).pipe(Effect.map((result) => result.issues?.map((issue) => issue.message)));

  it.effect('names the refinement it broke in zod’s words', () =>
    Effect.gen(function* () {
      expect(yield* issues(objectLocationsInput, { limit: 3 })).toEqual([
        'Provide an object ID or exact localized name',
      ]);
      expect(yield* issues(trainingInput, { minLevel: 20, maxLevel: 10 })).toEqual([
        'Invalid level range',
      ]);
    }),
  );
});
