// @effect-migrated allow=typescript/no-explicit-any: ToolDefinition is invariant in Input and Output (execute and label read them, inputSchema and execute produce them), so a record of differently typed tools erases them with any
import type { JSONValue, ToolResultPart } from 'ai';
import { Cause, Duration, Effect, JsonSchema, Predicate, Schema, SchemaIssue } from 'effect';
import type { SchemaAST } from 'effect';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from 'effect/StandardSchema';
import type * as Game from '../contract/game.ts';
import type * as WebFetch from '../integrations/web/web-fetch.ts';
import type { ToolPorts } from '../contract/tool-ports.ts';
import { zodJsonSchemaKey } from '../contract/tool-inputs.ts';
import { errorText, HostError } from '../contract/errors.ts';

/** The tool that loads one of Wisp's authored skills. */
export const SKILL = 'skill';

/** The call a tool answers, besides its input. */
export interface ToolContext {
  /** The agent session the call belongs to; the bridge resolves it to a chat. */
  readonly session: { readonly id: string };
  /** The model's id for this call. */
  readonly callId: string;
}

/**
 * The services an authored tool may use. The toolbox provides them, so a tool
 * reads them from its Effect's context and never checks whether they are there.
 */
export type ToolServices = Game.Service | WebFetch.Service | ToolPorts;

/**
 * A tool call that failed. The model reads `message` as the call's error, and
 * the turn goes on; `cause` is the original failure.
 */
export class ToolError extends Schema.TaggedError<ToolError>()('ToolError', {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** A failure as the model reads it: its message, as the AI SDK takes it from a thrown error. */
export const toolError = (cause: unknown) => new ToolError({ message: errorText(cause), cause });

/** A failed call to the host as the model reads it: the message of what failed. */
export const hostToolError = (error: HostError) => toolError(error.cause);

/**
 * Fails a call that runs past `budget` with a `ToolError` that says what did
 * not answer and for how long, so the model reads why the call ended and the
 * turn goes on. Only the budget produces it: stopping the turn interrupts the
 * call as before, and `subject` starts the sentence ("The game").
 */
export const toolDeadline =
  (subject: string, budget: Duration.Input) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: budget,
      orElse: () => Effect.fail(new ToolError({ message: unanswered(subject, budget) })),
    });

/** What a call that ran past its budget tells the model: what did not answer, and in how long. */
const unanswered = (subject: string, budget: Duration.Input) =>
  subject + ' did not answer within ' + Duration.toSeconds(budget) + ' seconds.';

/**
 * Fails a call to a host port that runs past `budget` with a `HostError` whose
 * timeout says which port did not answer and for how long, as `toolDeadline`
 * says it for the game and memory. `subject` starts the sentence ("Web search").
 */
export const hostDeadline =
  (subject: string, budget: Duration.Input) =>
  <A, R>(effect: Effect.Effect<A, HostError, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: budget,
      orElse: () =>
        Effect.fail(new HostError({ cause: new Cause.TimeoutError(unanswered(subject, budget)) })),
    });

/** A tool result shaped for the model, in the AI SDK tool-result form. */
export type ToolModelOutput = ToolResultPart['output'];

/**
 * A tool the model may call. `execute` fails with a `ToolError`, which the
 * model reads, and needs the services `R`: an authored tool reads
 * `ToolServices`, which the toolbox binds, so the tools of a turn need none.
 */
export interface ToolDefinition<Input = any, Output = any, R = ToolServices> {
  description: string;
  inputSchema: ToolInput<unknown, Input>;
  outputSchema?: StandardSchemaV1<unknown, Output> & StandardJSONSchemaV1<unknown, Output>;
  /**
   * Deferred tools stay out of every request until the model finds them with
   * `tool_search` and runs them with `tool_call`, which keeps the request's
   * tool list, and so the provider's prompt cache, stable.
   */
  deferred?: boolean;
  /** The turn ends once the model calls this tool, without another model step. */
  endsTurn?: boolean;
  /** Presentation-safe activity labels shown to the player. */
  label?: {
    start?: (input: Input) => string;
    complete?: (input: Input, output: Output) => string;
  };
  execute: (input: Input, ctx: ToolContext) => Effect.Effect<Output, ToolError, R>;
  /** What the model sees instead of the full output. */
  toModelOutput?: (output: Output) => ToolModelOutput;
  /** Capability switch that must be on for the model to see the tool. */
  capability?: string;
}

/** `Tool` with nothing left for its context to provide. */
type Bound<Tool> =
  Tool extends ToolDefinition<infer Input, infer Output, ToolServices>
    ? ToolDefinition<Input, Output, never>
    : never;

/** A tool of a turn: the toolbox bound its services, so it runs with the turn's context alone. */
export type TurnTool = Bound<ToolDefinition>;

type Draft = 'draft-2020-12' | 'draft-07';
const isDraft = (target: string): target is Draft =>
  target === 'draft-2020-12' || target === 'draft-07';

function jsonSchemaFor(
  document: JsonSchema.Document<'draft-2020-12'>,
  target: Draft,
): Record<string, unknown> {
  if (target === 'draft-2020-12') {
    const definitions = Object.keys(document.definitions).length
      ? { $defs: document.definitions }
      : {};
    return {
      $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
      ...document.schema,
      ...definitions,
    };
  }
  const draft07 = JsonSchema.toDocumentDraft07(document);
  const definitions = Object.keys(draft07.definitions).length
    ? { definitions: draft07.definitions }
    : {};
  return { $schema: JsonSchema.META_SCHEMA_URI_DRAFT_07, ...draft07.schema, ...definitions };
}

// The order zod's JSON Schema generator writes keywords in: a wrapper's
// `default` and `description` first, then the keywords of the type it wraps.
const zodKeywordOrder = [
  '$schema',
  'default',
  'description',
  'minItems',
  'maxItems',
  'type',
  'minLength',
  'maxLength',
  'exclusiveMinimum',
  'minimum',
  'exclusiveMaximum',
  'maximum',
  'enum',
  'const',
  'items',
  'properties',
  'required',
  'propertyNames',
  'additionalProperties',
];
const zodRank = (keyword: string) => {
  const rank = zodKeywordOrder.indexOf(keyword);
  return rank < 0 ? zodKeywordOrder.length : rank;
};
// Keywords whose value is a schema or a list of schemas, and those whose value
// maps names to schemas.
const schemaKeywords = new Set([
  'items',
  'additionalProperties',
  'not',
  'anyOf',
  'oneOf',
  'allOf',
  'prefixItems',
]);
const schemaMapKeywords = new Set(['properties', 'patternProperties', '$defs', 'definitions']);

const zodLayout = (schema: unknown) =>
  Predicate.isObject(schema) ? zodLayoutObject(schema) : schema;
const zodLayoutAll = (schemas: unknown) =>
  Array.isArray(schemas) ? schemas.map(zodLayout) : zodLayout(schemas);

const isSingleValue = Schema.is(Schema.Tuple([Schema.Unknown]));

/**
 * A record as zod wrote it: the schema of its keys (any string by default) and
 * of every value, which Effect writes under `additionalProperties`, or under
 * the one pattern of a record whose keys have one.
 */
const zodRecord = ({
  [zodJsonSchemaKey]: _form,
  patternProperties,
  ...schema
}: JsonSchema.JsonSchema): JsonSchema.JsonSchema => {
  const [patternValue] = Predicate.isObject(patternProperties)
    ? Object.values(patternProperties)
    : [];
  const value = Predicate.isObject(schema.additionalProperties)
    ? schema.additionalProperties
    : patternValue;
  return {
    ...schema,
    propertyNames: Predicate.isObject(schema.propertyNames)
      ? schema.propertyNames
      : { type: 'string' },
    additionalProperties: Predicate.isObject(value) ? value : {},
  };
};

/**
 * A JSON Schema written as zod wrote it: keywords in zod's order, `properties`
 * on every object, open objects without `additionalProperties: true`, and the
 * forms the `zodJsonSchemaKey` annotation names (`const` for a literal, `oneOf`
 * for a discriminated union, `propertyNames` and `additionalProperties` for a
 * record, and `description` after the other keywords for `descriptionLast`).
 */
function zodLayoutObject(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  const form = schema[zodJsonSchemaKey];
  if (form === 'record') return zodLayoutObject(zodRecord(schema));
  const entries = Object.entries(schema).flatMap(([keyword, value]): [string, unknown][] => {
    if (keyword === zodJsonSchemaKey) return [];
    if (keyword === 'additionalProperties' && value === true) return [];
    if (form === 'const' && keyword === 'enum' && isSingleValue(value)) {
      return [['const', value[0]]];
    }
    if (form === 'oneOf' && keyword === 'anyOf') return [['oneOf', zodLayoutAll(value)]];
    if (schemaKeywords.has(keyword)) return [[keyword, zodLayoutAll(value)]];
    if (schemaMapKeywords.has(keyword) && Predicate.isObject(value)) {
      const schemas = Object.entries(value).map(([name, entry]) => [name, zodLayout(entry)]);
      return [[keyword, Object.fromEntries(schemas)]];
    }
    return [[keyword, value]];
  });
  const closedBySchema = Predicate.isObject(schema.additionalProperties);
  if (schema.type === 'object' && !('properties' in schema) && !closedBySchema) {
    entries.push(['properties', {}]);
  }
  const rank = (keyword: string) =>
    form === 'descriptionLast' && keyword === 'description'
      ? zodKeywordOrder.length + 1
      : zodRank(keyword);
  // Array sorts are stable: keywords zod does not write keep Effect's order, last.
  entries.sort(([a], [b]) => rank(a) - rank(b));
  return Object.fromEntries(entries);
}

interface ToolInputOptions {
  /**
   * How the input decodes. With `rejectUnknownKeys`, an unknown key fails
   * validation and the model's JSON Schema closes every object, as
   * `Schema.toStandardJSONSchemaV1` cannot.
   */
  readonly parseOptions?: SchemaAST.ParseOptions | undefined;
  /**
   * `'zod'` writes the model's JSON Schema as zod did (see `zodLayoutObject`), so a
   * tool whose input moved from zod sends the model the same bytes.
   */
  readonly layout?: 'effect' | 'zod' | undefined;
}

/** The model's input does not match a tool's: its issues, as the Standard Schema words them. */
export class InvalidToolInput extends Schema.TaggedError<InvalidToolInput>()('InvalidToolInput', {
  message: Schema.String,
}) {}

/**
 * A tool's input: a Standard Schema for the AI SDK, which validates direct
 * calls, and `decode` for calls through `tool_call`, which fails as `validate`
 * reports.
 */
export type ToolInput<Encoded, Type> = StandardSchemaV1<Encoded, Type> &
  StandardJSONSchemaV1<Encoded, Type> & {
    readonly decode: (input: unknown) => Effect.Effect<Type, InvalidToolInput>;
  };

const issuesOf = SchemaIssue.makeFormatterStandardSchemaV1();

/** An Effect schema as a tool's input. */
export function effectToolInput<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  { parseOptions, layout = 'effect' }: ToolInputOptions = {},
): ToolInput<S['Encoded'], S['Type']> {
  const standard = Schema.toStandardSchemaV1(schema, { parseOptions });
  // The options `validate` decodes with.
  const decodeOptions: SchemaAST.ParseOptions = { errors: 'all', ...parseOptions };
  const decodeInput = Schema.decodeUnknownEffect(schema);
  const decode = (input: unknown) =>
    decodeInput(input, decodeOptions).pipe(
      Effect.mapError(
        (error) =>
          new InvalidToolInput({
            message: issuesOf(error.issue)
              .issues.map((issue) => issue.message)
              .join('; '),
          }),
      ),
    );
  // Effect's own converter answers any other target, or rejects it.
  const converter = Schema.toStandardJSONSchemaV1(schema)['~standard'].jsonSchema;
  const options = {
    onExcessProperty: parseOptions?.onExcessProperty,
    includeAnnotationKey: (key: string) => layout === 'zod' && key === zodJsonSchemaKey,
  };
  const shape = (json: JsonSchema.JsonSchema) => (layout === 'zod' ? zodLayoutObject(json) : json);
  const convert = (side: Schema.Constraint, { target }: StandardJSONSchemaV1.Options) =>
    isDraft(target)
      ? shape(jsonSchemaFor(Schema.toJsonSchemaDocument(side, options), target))
      : undefined;
  return {
    '~standard': {
      ...standard['~standard'],
      jsonSchema: {
        input: (request) => convert(schema, request) ?? converter.input(request),
        output: (request) => convert(Schema.toType(schema), request) ?? converter.output(request),
      },
    },
    decode,
  };
}

export function defineTool<Input, Output, R = never>(
  definition: ToolDefinition<Input, Output, R>,
): ToolDefinition<Input, Output, R> {
  return definition;
}

export const toolOutput = {
  text: (value: string): ToolModelOutput => ({ type: 'text', value }),
  errorText: (value: string): ToolModelOutput => ({ type: 'error-text', value }),
  json: (value: JSONValue): ToolModelOutput => ({ type: 'json', value }),
};
