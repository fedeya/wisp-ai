// @effect-migrated allow=typescript/no-explicit-any: ToolDefinition is invariant in Input and Output (execute and label read them, inputSchema and execute produce them), so a record of differently typed tools erases them with any
import type { JSONValue, ToolResultPart } from 'ai';
import { Duration, Effect, JsonSchema, Schema, SchemaIssue } from 'effect';
import type { SchemaAST } from 'effect';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from 'effect/StandardSchema';
import type * as Game from '../contract/game.ts';
import type * as WebFetch from '../integrations/web/web-fetch.ts';
import type { ToolPorts } from '../contract/tool-ports.ts';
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
      orElse: () =>
        Effect.fail(
          new ToolError({
            message: subject + ' did not answer within ' + Duration.toSeconds(budget) + ' seconds.',
          }),
        ),
    });

/**
 * Fails a host call that runs past `budget` with the timeout's own reason, as
 * the bridge request it replaces failed, so the model reads the same message.
 */
export const hostDeadline =
  (budget: Duration.Input) =>
  <A, R>(effect: Effect.Effect<A, HostError, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: budget,
      orElse: () =>
        Effect.fail(
          new HostError({
            cause: new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
          }),
        ),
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

interface ToolInputOptions {
  /**
   * How the input decodes. With `rejectUnknownKeys`, an unknown key fails
   * validation and the model's JSON Schema closes every object, as
   * `Schema.toStandardJSONSchemaV1` cannot.
   */
  readonly parseOptions?: SchemaAST.ParseOptions | undefined;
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
  { parseOptions }: ToolInputOptions = {},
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
  const options = { onExcessProperty: parseOptions?.onExcessProperty };
  const convert = (side: Schema.Constraint, { target }: StandardJSONSchemaV1.Options) =>
    isDraft(target) ? jsonSchemaFor(Schema.toJsonSchemaDocument(side, options), target) : undefined;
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
