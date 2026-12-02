import { expect, it } from '@effect/vitest';
import { Deferred, Effect, Schema } from 'effect';
import { HostError } from '../src/contract/errors.ts';
import { connectionModel } from '../src/models/connection-model.ts';

const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Hello' }] }];
const subscription = { model: 'gpt-5.4', effort: 'provider-default' };
/** A controller the test aborts the way the AI SDK's caller would. */
const abortController = () => new AbortController();

it.effect('the AI SDK reads what the host failed with, as fetch would reject', () =>
  Effect.gen(function* () {
    const cause = new Error('The host is down');
    const model = yield* connectionModel({
      selected: subscription,
      send: () => Effect.fail(new HostError({ cause })),
      webSearchEnabled: Effect.succeed(false),
    });
    const failure = yield* Effect.flip(
      Effect.tryPromise({ try: () => model.doGenerate({ prompt }), catch: (error) => error }),
    );
    expect(failure).toBe(cause);
  }),
);

it.effect('aborting a request interrupts the send and rejects with the signal reason', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const model = yield* connectionModel({
      selected: subscription,
      send: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      webSearchEnabled: Effect.succeed(false),
    });
    const controller = abortController();
    const generating = model.doGenerate({ prompt, abortSignal: controller.signal });
    yield* Deferred.await(started);
    controller.abort();
    const failure = yield* Effect.flip(
      Effect.tryPromise({ try: () => generating, catch: (error) => error }),
    );
    expect(failure).toBe(controller.signal.reason);
    yield* Deferred.await(interrupted);
  }),
);

it.effect('aborting while the web search switch is read rejects with the signal reason', () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const model = yield* connectionModel({
      selected: subscription,
      send: () => Effect.die('Not sent'),
      webSearchEnabled: Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      ),
    });
    const controller = abortController();
    const generating = model.doGenerate({ prompt, abortSignal: controller.signal });
    yield* Deferred.await(reading);
    controller.abort();
    // What the request rejected with, or a marker that it did not reject.
    const failure = yield* Effect.promise(() =>
      generating.then(
        () => 'resolved',
        (error: unknown) => error,
      ),
    );
    expect(failure).toBe(controller.signal.reason);
    yield* Deferred.await(interrupted);
  }),
);

it.effect('a connection without its provider or model ID is not a model', () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(
      connectionModel({
        selected: { model: 'connection:x:y', effort: 'medium', connectionId: 'x' },
        send: () => Effect.never,
        webSearchEnabled: Effect.succeed(false),
      }),
    );
    expect(failure).toMatchObject({
      _tag: 'InvalidConnectionModel',
      message: 'Invalid connection model settings.',
    });
  }),
);

it.effect('web search is not read for a model that cannot search', () =>
  Effect.gen(function* () {
    const bodies: string[] = [];
    const model = yield* connectionModel({
      selected: { ...subscription, webSearchAvailable: false },
      send: ({ body }) =>
        Effect.sync(() => bodies.push(body)).pipe(
          Effect.andThen(Effect.fail(new HostError({ cause: new Error('Captured') }))),
        ),
      webSearchEnabled: Effect.die('The switch was read'),
    });
    yield* Effect.flip(
      Effect.tryPromise({
        try: () =>
          model.doGenerate({
            prompt,
            tools: [
              {
                type: 'function',
                name: 'web__web_search',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          }),
        catch: (error) => error,
      }),
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain('web__web_search');
  }),
);

/** A tool whose input has a record with key rules, which JSON Schema writes as `propertyNames`. */
const recordTool = {
  type: 'function' as const,
  name: 'label',
  inputSchema: {
    type: 'object' as const,
    properties: {
      references: {
        type: 'object' as const,
        additionalProperties: { type: 'string' as const },
        propertyNames: { type: 'string' as const, pattern: '^[a-z]+$' },
      },
      propertyNames: { type: 'string' as const, default: 'kept' },
      nested: {
        anyOf: [
          { type: 'object' as const, propertyNames: { type: 'string' as const } },
          { type: 'null' as const },
        ],
      },
    },
  },
};

/** What the OpenAI models send for `recordTool`. */
const openAIInput = {
  type: 'object',
  properties: {
    references: { type: 'object', additionalProperties: { type: 'string' } },
    propertyNames: { type: 'string', default: 'kept' },
    nested: { anyOf: [{ type: 'object' }, { type: 'null' }] },
  },
};

const SentTools = Schema.fromJsonString(
  Schema.Struct({ tools: Schema.Array(Schema.Struct({ parameters: Schema.Unknown })) }),
);

/** A completed Responses API answer, so the call returns its warnings. */
const completed = () =>
  Response.json({
    id: 'response-test',
    created_at: 1,
    model: 'gpt-test',
    status: 'completed',
    output: [
      {
        type: 'message',
        id: 'message-test',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Ready', annotations: [] }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  });

for (const [name, selected] of [
  ['the ChatGPT subscription', subscription],
  [
    'an OpenAI connection',
    {
      model: 'connection:c1:gpt-test',
      effort: 'medium',
      connectionId: 'c1',
      provider: 'openai',
      modelId: 'gpt-test',
    },
  ],
] as const) {
  it.effect(`${name} gets tool schemas without propertyNames and no SDK warning`, () =>
    Effect.gen(function* () {
      const bodies: string[] = [];
      const model = yield* connectionModel({
        selected,
        send: ({ body }) => Effect.sync(() => bodies.push(body)).pipe(Effect.as(completed())),
        webSearchEnabled: Effect.succeed(false),
      });
      const result = yield* Effect.promise(() => model.doGenerate({ prompt, tools: [recordTool] }));
      expect(result.warnings).toEqual([]);
      expect(bodies).toHaveLength(1);
      const sent = yield* Schema.decodeUnknownEffect(SentTools)(bodies[0]);
      expect(sent.tools.map((tool) => tool.parameters)).toEqual([openAIInput]);
    }),
  );
}

it.effect('a provider that reads propertyNames still gets it', () =>
  Effect.gen(function* () {
    const bodies: string[] = [];
    const model = yield* connectionModel({
      selected: {
        model: 'connection:c2:claude-test',
        effort: 'medium',
        connectionId: 'c2',
        provider: 'anthropic',
        modelId: 'claude-test',
      },
      send: ({ body }) =>
        Effect.sync(() => bodies.push(body)).pipe(
          Effect.andThen(Effect.fail(new HostError({ cause: new Error('Captured') }))),
        ),
      webSearchEnabled: Effect.succeed(false),
    });
    // The host fails the request once the test has its body.
    yield* Effect.exit(Effect.promise(() => model.doGenerate({ prompt, tools: [recordTool] })));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('"propertyNames":{"type":"string","pattern":"^[a-z]+$"}');
  }),
);
