// @effect-migrated
import type { JSONValue, ToolResultPart } from 'ai';
import { Cause, Duration, Effect, JsonSchema, Option, Result, Schema, SchemaIssue } from 'effect';
import type { Context, SchemaAST } from 'effect';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from 'effect/StandardSchema';
import type * as Game from '../contract/game.ts';
import type * as TheWoWDB from '../integrations/thewowdb/thewowdb.ts';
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
export type ToolServices = Game.Service | WebFetch.Service | TheWoWDB.Service | ToolPorts;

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
 * A tool the model may call, as its author writes it. `execute` fails with a
 * `ToolError`, which the model reads, and needs the services `R`: an authored
 * tool reads `ToolServices`, which the toolbox binds. `defineTool` turns it
 * into a `Tool`, which no longer shows `Input` and `Output`.
 *
 * What reaches `toModelOutput` and a completed label is the call's output,
 * or the response an eval's fixture gave instead, so they read it as `unknown`.
 */
export interface ToolDefinition<Input, Output, R = ToolServices> {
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
  /**
   * Presentation-safe activity labels shown to the player, from the call's
   * decoded input. A call whose input does not decode shows none.
   */
  label?: {
    start?: (input: Input) => string;
    complete?: (input: Input, output: unknown) => string;
  };
  execute: (input: Input, ctx: ToolContext) => Effect.Effect<Output, ToolError, R>;
  /** What the model sees instead of the full output. */
  toModelOutput?: (output: unknown) => ToolModelOutput;
}

/**
 * A call's input: the AI SDK's decoded input of a direct call it validated, or
 * the input the model sent, through `tool_call` or in a direct call the AI SDK
 * rejected.
 */
export type CallInput = { readonly decoded: unknown } | { readonly sent: unknown };

/** A tool's activity labels for a call; none when its input does not decode or the label throws. */
export interface ToolLabels {
  readonly start: (input: CallInput) => string | undefined;
  readonly complete: (input: CallInput, output: unknown) => string | undefined;
}

/**
 * A tool as the registry and a turn hold it, whatever its input and output:
 * `use` hands its definition, with those types, to a caller that works for any.
 */
export interface Tool<R = ToolServices> {
  readonly description: string;
  readonly deferred: boolean;
  readonly endsTurn: boolean;
  /** Capability switch that must be on for the model to see the tool. */
  readonly capability: string | undefined;
  readonly labels: ToolLabels;
  readonly use: <A>(open: <Input>(definition: ToolDefinition<Input, unknown, R>) => A) => A;
}

/** A tool of a turn: the toolbox bound its services, so it runs with the turn's context alone. */
export type TurnTool = Tool<never>;

/** `label`, or none when it throws. */
const safeLabel = (label: () => string | undefined) => Result.getOrUndefined(Result.try(label));

/** `tool` running on `services`, so it needs nothing else. */
export const bindTool = <R>(tool: Tool<R>, services: Context.Context<R>): TurnTool => ({
  ...tool,
  use: (open) =>
    tool.use((definition) =>
      open({
        ...definition,
        execute: (input, ctx) =>
          definition.execute(input, ctx).pipe(Effect.provideContext(services)),
      }),
    ),
});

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
 * calls, `decode` for calls through `tool_call`, which fails as `validate`
 * reports, and `read` for the labels of a call.
 */
export type ToolInput<Encoded, Type> = StandardSchemaV1<Encoded, Type> &
  StandardJSONSchemaV1<Encoded, Type> & {
    readonly decode: (input: unknown) => Effect.Effect<Type, InvalidToolInput>;
    /** A call's input as this type: decoded input is checked, sent input decoded. */
    readonly read: (input: CallInput) => Option.Option<Type>;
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
  const decodeSent = Schema.decodeUnknownOption(schema);
  const isType = Schema.is(Schema.toType(schema));
  const read = (input: CallInput): Option.Option<S['Type']> =>
    'decoded' in input
      ? isType(input.decoded)
        ? Option.some(input.decoded)
        : Option.none()
      : decodeSent(input.sent, decodeOptions);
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
    read,
  };
}

/** A tool from its definition; its labels read the call's decoded input. */
export function defineTool<Input, Output, R = never>(
  definition: ToolDefinition<Input, Output, R>,
): Tool<R> {
  const { start, complete } = definition.label ?? {};
  const label = <A>(input: CallInput, text: ((input: Input) => A) | undefined) =>
    Option.getOrUndefined(Option.map(definition.inputSchema.read(input), (read) => text?.(read)));
  return {
    description: definition.description,
    deferred: definition.deferred ?? false,
    endsTurn: definition.endsTurn ?? false,
    capability: undefined,
    labels: {
      start: (input) => safeLabel(() => label(input, start)),
      complete: (input, output) =>
        safeLabel(() => label(input, complete && ((read) => complete(read, output)))),
    },
    use: (open) => open(definition),
  };
}

export const toolOutput = {
  text: (value: string): ToolModelOutput => ({ type: 'text', value }),
  errorText: (value: string): ToolModelOutput => ({ type: 'error-text', value }),
  json: (value: JSONValue): ToolModelOutput => ({ type: 'json', value }),
};
