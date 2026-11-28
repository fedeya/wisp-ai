import { hasToolCall, isStepCount, tool, type StopCondition, type ToolSet } from 'ai';
import { Effect, Schema } from 'effect';
// For an authored tool whose schema is still zod, `ToolDefinition`'s zod branch; it goes with that branch.
import { z } from 'zod';
import { KeyedRecord, withDefault } from '../contract/tool-inputs.ts';
import type { AuthoredSkill } from '../wisp/content.ts';
import { effectToolInput, ToolError } from './tool.ts';
import type { ToolDefinition, TurnTool } from './tool.ts';

export type ToolStubOutcome = { response: unknown } | { throw: { message: string } };
/** Evals answer tools from fixtures: a stub result replaces the tool's own. */
export type ToolStub = (tool: string, input: unknown) => ToolStubOutcome | undefined;

/** A fixture's answer as the tool's: its response, or its failure for the model to read. */
export const stubbed = (outcome: ToolStubOutcome): Effect.Effect<unknown, ToolError> =>
  'throw' in outcome
    ? Effect.fail(new ToolError({ message: outcome.throw.message }))
    : Effect.succeed(outcome.response);

/** The two fixed tools that reach every deferred tool, so the tool list never changes. */
export const TOOL_SEARCH = 'tool_search';
export const TOOL_CALL = 'tool_call';
/** Loads one of Wisp's authored skills. */
export const SKILL = 'skill';
/** Agent tools that are not player-facing activity. */
export const CONTROL_TOOLS = new Set([TOOL_SEARCH, SKILL]);
export const MAX_STEPS = 40;

// zod's `z.string().min(1)`, for the inputs of the fixed tools.
const NonEmpty = Schema.String.check(Schema.isMinLength(1));

/** What the model passes `tool_call`: a tool's name and its input object. */
const callInput = Schema.Struct({
  name: NonEmpty,
  input: withDefault(KeyedRecord(Schema.String, Schema.Unknown), () => ({})),
});
/** The input object `tool_call` passes to the tool it runs. */
export type DeferredInput = (typeof callInput.Type)['input'];

/** A tool reached through tool_call: an authored deferred tool or an MCP tool. */
export interface DeferredTool {
  name: string;
  description: string;
  inputSchema: unknown;
  label?: ToolDefinition['label'];
  run: (
    input: DeferredInput,
    call: { session: string; callId: string },
  ) => Effect.Effect<unknown, ToolError>;
}

function words(text: string) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
}

/** Ranks deferred tools by query words found in their names, then descriptions. */
export function searchTools(tools: DeferredTool[], query: string, limit = 8) {
  const wanted = new Set(words(query));
  return tools
    .map((tool) => {
      const name = words(tool.name);
      const description = words(tool.description);
      let score = 0;
      for (const word of wanted) {
        score += name.includes(word) ? 3 : 0;
        score += description.includes(word) ? 1 : 0;
      }
      return { tool, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, limit)
    .map(({ tool }) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
}

// What tool_search shows for a deferred tool, in the draft zod's schemas use.
function jsonSchema(schema: ToolDefinition['inputSchema']) {
  return 'safeParse' in schema
    ? z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' })
    : schema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
}

const parseInput = Effect.fnUntraced(function* (
  name: string,
  schema: ToolDefinition['inputSchema'],
  input: unknown,
) {
  const prefix = 'Invalid input for ' + name + ': ';
  if ('safeParse' in schema) {
    const parsed = schema.safeParse(input);
    if (parsed.success) return parsed.data;
    return yield* new ToolError({ message: prefix + z.prettifyError(parsed.error) });
  }
  return yield* schema
    .decode(input)
    .pipe(Effect.mapError((invalid) => new ToolError({ message: prefix + invalid.message })));
});

/** An authored tool as tool_call runs it: input validated against its schema, then executed. */
export function authored(name: string, tool: TurnTool, stub?: ToolStub): DeferredTool {
  return {
    name,
    description: tool.description,
    inputSchema: jsonSchema(tool.inputSchema),
    label: tool.label,
    run: (input, call) =>
      parseInput(name, tool.inputSchema, input).pipe(
        Effect.flatMap((parsed) => {
          const fixture = stub?.(name, parsed);
          return fixture
            ? stubbed(fixture)
            : tool.execute(parsed, { session: { id: call.session }, callId: call.callId });
        }),
      ),
  };
}

/**
 * The AI SDK tools of one turn: direct tools, the skill loader, and tool_search
 * with tool_call for the deferred ones. Labels and the deferred catalog
 * describe calls to the bridge as the tools they run. A tool that fails
 * answers the model with its error; the turn goes on.
 *
 * The AI SDK calls each tool from its own callback, so a call runs there with
 * the context of the turn that assembles the tools, and stops when the call's
 * signal, or else the turn's, aborts.
 */
export const assembleTools = Effect.fnUntraced(function* (options: {
  session: string;
  signal: AbortSignal;
  direct: Record<string, TurnTool>;
  deferred: DeferredTool[];
  skills: AuthoredSkill[];
  stub?: ToolStub;
}) {
  const { session, signal, direct, skills, stub } = options;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const run = <A>(call: () => Effect.Effect<A, ToolError>, callSignal: AbortSignal | undefined) =>
    runPromise(Effect.suspend(call), { signal: callSignal ?? signal });
  const labels = new Map<string, ToolDefinition['label']>();
  const deferred = new Map(options.deferred.map((entry) => [entry.name, entry]));
  // tool_call also reaches direct tools, for a model that routes every call through it.
  const callable = new Map([
    ...deferred,
    ...Object.entries(direct).map(([name, entry]) => [name, authored(name, entry, stub)] as const),
  ]);
  const tools: ToolSet = {};
  for (const [name, definition] of Object.entries(direct)) {
    labels.set(name, definition.label);
    const toModelOutput = definition.toModelOutput;
    tools[name] = tool({
      description: definition.description,
      inputSchema: definition.inputSchema,
      execute: (input: unknown, context) =>
        run(() => {
          const fixture = stub?.(name, input);
          return fixture
            ? stubbed(fixture)
            : definition.execute(input, { session: { id: session }, callId: context.toolCallId });
        }, context.abortSignal),
      ...(toModelOutput ? { toModelOutput: ({ output }) => toModelOutput(output) as never } : {}),
    });
  }
  if (skills.length) {
    tools[SKILL] = tool({
      description: "Load one of Wisp's authored skills by name and follow its instructions.",
      inputSchema: effectToolInput(Schema.Struct({ name: NonEmpty }), { layout: 'zod' }),
      execute: ({ name }) => {
        const skill = skills.find((entry) => entry.name === name);
        // An answer, not a failure: the model picks another skill from the list.
        return skill
          ? { name: skill.name, instructions: skill.instructions }
          : 'Skill "' +
              name +
              '" not found. Available skills: ' +
              skills.map((entry) => entry.name).join(', ');
      },
      toModelOutput: ({ output }) =>
        typeof output === 'string'
          ? { type: 'text', value: output }
          : { type: 'json', value: output },
    });
  }
  if (deferred.size) {
    tools[TOOL_SEARCH] = tool({
      description:
        'Find deferred tools (local game, catalog and integration tools, and external MCP connections) by keywords. Returns names, descriptions and input schemas. Discovery performs no game action.',
      inputSchema: effectToolInput(Schema.Struct({ query: NonEmpty }), { layout: 'zod' }),
      execute: ({ query }) => {
        const results = searchTools(options.deferred, query);
        return results.length
          ? { results }
          : { results, available: options.deferred.map((entry) => entry.name) };
      },
    });
    tools[TOOL_CALL] = tool({
      description:
        'Run a deferred tool found with tool_search. Pass its exact name and an input object matching its schema.',
      inputSchema: effectToolInput(callInput, { layout: 'zod' }),
      execute: ({ name, input }, context) =>
        run(() => {
          const target = callable.get(name);
          return target
            ? target.run(input, { session, callId: context.toolCallId })
            : Effect.fail(
                new ToolError({
                  message: 'Unknown or disabled tool: ' + name + '. Use tool_search to find tools.',
                }),
              );
        }, context.abortSignal),
    });
  }
  return { tools, labels, deferred };
});

/** Stops when the last step ran one of `names` through tool_call, which direct tools also accept. */
export function ranThroughCall(names: ReadonlySet<string>): StopCondition<ToolSet> {
  return ({ steps }) =>
    steps.at(-1)?.toolResults.some((result) => {
      if (result.toolName !== TOOL_CALL) return false;
      const target = (result.input as { name?: unknown } | undefined)?.name;
      return typeof target === 'string' && names.has(target);
    }) ?? false;
}

/** Run options of a turn: the step budget, endsTurn tools and reasoning effort. */
export function turnOptions(
  direct: Record<string, TurnTool>,
  selected: { provider?: string; effort: string },
) {
  const endsTurn = Object.entries(direct)
    .filter(([, definition]) => definition.endsTurn)
    .map(([name]) => name);
  return {
    stopWhen: [
      isStepCount(MAX_STEPS),
      ...(endsTurn.length ? [hasToolCall(...endsTurn), ranThroughCall(new Set(endsTurn))] : []),
    ],
    ...(selected.provider || selected.effort === 'provider-default'
      ? {}
      : { providerOptions: { openai: { reasoningEffort: selected.effort } } }),
  };
}
