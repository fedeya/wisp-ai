import { expect, it } from '@effect/vitest';
import { asSchema, generateText, isStepCount } from 'ai';
import type { ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { Deferred, Effect, Exit, Fiber, Layer, Schema, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { Service as Game, unavailableGameAccess } from '../src/contract/game.ts';
import { NoArgs, withDefault } from '../src/contract/tool-inputs.ts';
import { runGame } from '../src/tools/game-tool.ts';
import { defineTool, effectToolInput, SKILL, ToolError } from '../src/tools/tool.ts';
import type { TurnTool } from '../src/tools/tool.ts';
import { stepUsage } from '../src/execution/usage.ts';
import { TurnEvents } from '../src/execution/turn-events.ts';
import { assembleTools, authored, TOOL_CALL, TOOL_SEARCH } from '../src/execution/turn-tools.ts';

const assembled = assembleTools({
  session: 'session',
  signal: AbortSignal.abort(),
  direct: {},
  deferred: [{ name: 'map', description: 'Map.', inputSchema: {}, run: () => Effect.succeed({}) }],
  skills: [{ name: 'gear', description: 'Gear.', instructions: 'Read the gear.' }],
});
const fixedTool = (name: string) =>
  Effect.flatMap(assembled, ({ tools }) => {
    const tool = tools[name];
    return tool ? Effect.succeed(asSchema(tool.inputSchema)) : Effect.die(new Error(name));
  });

it.effect('the fixed tools show the model the JSON Schema Effect writes for them', () =>
  Effect.gen(function* () {
    const json = Effect.fnUntraced(function* (name: string) {
      const schema = yield* fixedTool(name);
      return JSON.stringify(yield* Effect.promise(() => Promise.resolve(schema.jsonSchema)));
    });
    const draft07 = '{"$schema":"http://json-schema.org/draft-07/schema#","type":"object",';
    expect(yield* json(SKILL)).toBe(
      draft07 +
        '"properties":{"name":{"type":"string","minLength":1}},"required":["name"],"additionalProperties":false}',
    );
    expect(yield* json(TOOL_SEARCH)).toBe(
      draft07 +
        '"properties":{"query":{"type":"string","minLength":1}},"required":["query"],"additionalProperties":false}',
    );
    expect(yield* json(TOOL_CALL)).toBe(
      draft07 +
        '"properties":{"name":{"type":"string","minLength":1},"input":{"type":"object","patternProperties":{"^(?!__proto__$)":{}},"additionalProperties":false,"propertyNames":{"type":"string"},"default":{}}},"required":["name"],"additionalProperties":false}',
    );
  }),
);

it.effect('tool_call defaults its input and drops an own __proto__ key, as zod did', () =>
  Effect.gen(function* () {
    const schema = yield* fixedTool(TOOL_CALL);
    const validate = (input: unknown) =>
      Effect.promise(() => Promise.resolve(schema.validate?.(input)));
    expect(yield* validate({ name: 'map' })).toEqual({
      success: true,
      value: { name: 'map', input: {} },
    });
    const own = yield* validate(JSON.parse('{"name":"map","input":{"__proto__":{"x":1},"y":2}}'));
    expect(own).toEqual({ success: true, value: { name: 'map', input: { y: 2 } } });
    expect((yield* validate({ name: '' }))?.success).toBe(false);
    expect((yield* validate({ name: 'map', input: [] }))?.success).toBe(false);
  }),
);

it('step usage reads counts as numbers or details, missing, undefined or null', () => {
  expect(
    stepUsage({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: undefined,
      reasoningTokens: null,
    }),
  ).toEqual({ inputTokens: 10, outputTokens: 5 });
  expect(
    stepUsage({
      inputTokens: { total: 10, noCache: 4, cacheRead: 6, cacheWrite: undefined },
      outputTokens: { total: 5, text: 3, reasoning: 2 },
    }),
  ).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 6, reasoningTokens: 2 });
  expect(stepUsage({ inputTokens: Number.NaN, outputTokens: 5 })).toBeUndefined();
  expect(stepUsage({ inputTokens: { total: undefined }, outputTokens: 5 })).toBeUndefined();
  expect(stepUsage(null)).toBeUndefined();
});

/** A map tool whose zone defaults to Elwynn, and whose labels name the zone they read. */
const zoneTool = (deferred: boolean) =>
  defineTool({
    deferred,
    description: 'Map.',
    inputSchema: effectToolInput(
      Schema.Struct({ zone: withDefault(Schema.String, () => 'Elwynn') }),
    ),
    label: {
      start: ({ zone }) => 'Opening ' + zone,
      complete: () => {
        throw new Error('label failed');
      },
    },
    execute: ({ zone }) => Effect.succeed({ zone }),
  });

/** The bridge events of one turn whose tools are `direct` and `deferred`. */
const turnEvents = (direct: Record<string, TurnTool>, deferred: Record<string, TurnTool>) =>
  Effect.map(
    assembleTools({
      session: 'session',
      signal: AbortSignal.abort(),
      direct,
      deferred: Object.entries(deferred).map(([name, tool]) => authored(name, tool)),
      skills: [],
    }),
    (tools) => new TurnEvents(tools),
  );

it.effect(
  'a tool_call is shown as the deferred tool it runs, labelled from its decoded input',
  () =>
    Effect.gen(function* () {
      const events = yield* turnEvents({}, { map: zoneTool(true) });
      // The label reads the default the tool's input fills in, not the model's raw input.
      const [requested] = events.read({
        type: 'tool-call',
        toolCallId: 'call',
        toolName: TOOL_CALL,
        input: { name: 'map', input: {} },
      });
      expect(requested?.data).toEqual({
        callId: 'call',
        input: {},
        capability: { name: 'map', label: 'Opening Elwynn', kind: 'tool' },
      });
      // A label that throws is left out.
      const [settled] = events.read({
        type: 'tool-result',
        toolCallId: 'call',
        toolName: TOOL_CALL,
        input: { name: 'map', input: {} },
        output: {},
      });
      expect(settled?.data).toEqual({ callId: 'call', outcome: 'completed', output: {} });
    }),
);

it.effect('a call whose input does not decode shows no label', () =>
  Effect.gen(function* () {
    const events = yield* turnEvents({ map: zoneTool(false) }, { deferredMap: zoneTool(true) });
    // The AI SDK hands a direct call it rejected over with the model's raw input.
    const [direct] = events.read({
      type: 'tool-call',
      toolCallId: 'direct',
      toolName: 'map',
      input: { zone: 5 },
      dynamic: true,
      invalid: true,
      error: new Error('Invalid input'),
    });
    expect(direct?.data).toMatchObject({ capability: { name: 'map', label: undefined } });
    const [deferred] = events.read({
      type: 'tool-call',
      toolCallId: 'deferred',
      toolName: TOOL_CALL,
      input: { name: 'deferredMap', input: { zone: 5 } },
    });
    expect(deferred?.data).toMatchObject({ capability: { name: 'deferredMap', label: undefined } });
    // A direct call the AI SDK validated is labelled from the input it decoded.
    const [valid] = events.read({
      type: 'tool-call',
      toolCallId: 'valid',
      toolName: 'map',
      input: { zone: 'Durotar' },
    });
    expect(valid?.data).toMatchObject({ capability: { name: 'map', label: 'Opening Durotar' } });
  }),
);

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

/**
 * One model step that calls `name` with `input`, run by the AI SDK as a turn
 * runs it: the call's result, or its error as the model reads it.
 */
const callTool = (tools: ToolSet, name: string, input: unknown, abortSignal?: AbortSignal) =>
  Effect.tryPromise({
    try: () =>
      generateText({
        model: new MockLanguageModelV4({
          doGenerate: async () => ({
            content: [
              {
                type: 'tool-call',
                toolCallId: 'call',
                toolName: name,
                input: JSON.stringify(input),
              },
            ],
            finishReason: { unified: 'tool-calls', raw: undefined },
            usage,
            warnings: [],
          }),
        }),
        tools,
        prompt: 'Call the tool.',
        stopWhen: isStepCount(1),
        abortSignal,
      }),
    catch: (error) => error,
  }).pipe(
    Effect.map(({ content }) =>
      content.find((part) => part.type === 'tool-result' || part.type === 'tool-error'),
    ),
  );

const failing = defineTool({
  description: 'Fails.',
  inputSchema: effectToolInput(NoArgs),
  execute: (): Effect.Effect<unknown, ToolError> =>
    Effect.fail(new ToolError({ message: 'No active connection for this character' })),
});

it.effect('a failed call reaches the model as its message, also through tool_call', () =>
  Effect.gen(function* () {
    const { tools } = yield* assembleTools({
      session: 'session',
      signal: yield* Effect.abortSignal,
      direct: { failing },
      deferred: [
        { name: 'map', description: 'Map.', inputSchema: {}, run: () => Effect.succeed({}) },
      ],
      skills: [],
    });
    expect(yield* callTool(tools, 'failing', {})).toMatchObject({
      type: 'tool-error',
      error: { _tag: 'ToolError', message: 'No active connection for this character' },
    });
    expect(yield* callTool(tools, TOOL_CALL, { name: 'failing', input: {} })).toMatchObject({
      type: 'tool-error',
      error: { message: 'No active connection for this character' },
    });
    expect(yield* callTool(tools, TOOL_CALL, { name: 'missing', input: {} })).toMatchObject({
      type: 'tool-error',
      error: { message: 'Unknown or disabled tool: missing. Use tool_search to find tools.' },
    });
    expect(yield* callTool(tools, TOOL_CALL, { name: 'map', input: {} })).toMatchObject({
      type: 'tool-result',
      output: {},
    });
  }),
);

it.effect('a fixture answers in place of the tool, and its failure is what the model reads', () =>
  Effect.gen(function* () {
    const { tools } = yield* assembleTools({
      session: 'session',
      signal: yield* Effect.abortSignal,
      direct: { failing },
      deferred: [],
      skills: [],
      stub: (name) => (name === 'failing' ? { throw: { message: 'Fixture failure' } } : undefined),
    });
    expect(yield* callTool(tools, 'failing', {})).toMatchObject({
      type: 'tool-error',
      error: { message: 'Fixture failure' },
    });
  }),
);

it.effect('a call is interrupted when its signal aborts', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const hanging = defineTool({
      description: 'Waits.',
      inputSchema: effectToolInput(NoArgs),
      execute: (): Effect.Effect<unknown> =>
        Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
    });
    const { tools } = yield* assembleTools({
      session: 'session',
      signal: yield* Effect.abortSignal,
      direct: { hanging },
      deferred: [],
      skills: [],
    });
    // The turn's signal, which the test aborts by closing its scope.
    const turn = yield* Scope.make();
    const signal = yield* Effect.abortSignal.pipe(Scope.provide(turn));
    const call = yield* Effect.forkChild(Effect.exit(callTool(tools, 'hanging', {}, signal)));
    yield* Deferred.await(started);
    yield* Scope.close(turn, Exit.void);
    expect(yield* Deferred.await(interrupted)).toBeUndefined();
    yield* Fiber.join(call);
  }),
);

/**
 * A tool whose game call never answers: it signals when the call starts and
 * when the call is interrupted.
 */
const waitingOnGame = (started: Deferred.Deferred<void>, interrupted?: Deferred.Deferred<void>) =>
  defineTool({
    description: 'Reads the game.',
    inputSchema: effectToolInput(NoArgs),
    execute: () =>
      runGame((game) => game.readTarget('session', {})).pipe(
        Effect.provide(
          Layer.succeed(
            Game,
            Game.of({
              ...unavailableGameAccess,
              readTarget: () =>
                Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
                  Effect.onInterrupt(() =>
                    interrupted ? Deferred.succeed(interrupted, undefined) : Effect.void,
                  ),
                ),
            }),
          ),
        ),
      ),
  });

it.effect('a game call past its budget reaches the model as a tool error that says so', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const { tools } = yield* assembleTools({
      session: 'session',
      signal: yield* Effect.abortSignal,
      direct: { waiting: waitingOnGame(started) },
      deferred: [],
      skills: [],
    });
    const call = yield* Effect.forkChild(callTool(tools, 'waiting', {}));
    yield* Deferred.await(started);
    yield* TestClock.adjust('35 seconds');
    expect(yield* Fiber.join(call)).toMatchObject({
      type: 'tool-error',
      error: { _tag: 'ToolError', message: 'The game did not answer within 35 seconds.' },
    });
  }),
);

it.effect('a game call is still interrupted, not failed, when the turn stops it', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const { tools } = yield* assembleTools({
      session: 'session',
      signal: yield* Effect.abortSignal,
      direct: { waiting: waitingOnGame(started, interrupted) },
      deferred: [],
      skills: [],
    });
    const turn = yield* Scope.make();
    const signal = yield* Effect.abortSignal.pipe(Scope.provide(turn));
    const call = yield* Effect.forkChild(Effect.exit(callTool(tools, 'waiting', {}, signal)));
    yield* Deferred.await(started);
    yield* TestClock.adjust('10 seconds');
    yield* Scope.close(turn, Exit.void);
    // The game call stops with the turn, well before its budget.
    expect(yield* Deferred.await(interrupted)).toBeUndefined();
    const exit = yield* Fiber.join(call);
    // The model reads no timeout from it.
    expect(Exit.isSuccess(exit) ? JSON.stringify(exit.value) : '').not.toContain('did not answer');
  }),
);

it.effect('a tool input decodes as its Standard Schema validates, with the same issues', () =>
  Effect.gen(function* () {
    const input = effectToolInput(
      Schema.Struct({ key: Schema.String.check(Schema.isMinLength(2)), count: Schema.Number }),
      { parseOptions: rejectUnknownKeys },
    );
    const invalid = { key: 'a', count: 'x', extra: true };
    const validated = yield* Effect.promise(() =>
      Promise.resolve(input['~standard'].validate(invalid)),
    );
    const issues = (validated.issues ?? []).map((issue) => issue.message);
    expect(issues.length).toBeGreaterThan(1);
    expect((yield* Effect.flip(input.decode(invalid))).message).toBe(issues.join('; '));
    expect(yield* input.decode({ key: 'ab', count: 1 })).toEqual({ key: 'ab', count: 1 });
  }),
);
