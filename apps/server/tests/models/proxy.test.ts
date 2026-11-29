import { assert, it } from '@effect/vitest';
import { createOpenAI } from '@ai-sdk/openai';
import { Effect, Layer, Ref, Schema, Stream } from 'effect';
import type { Scope } from 'effect';
import { HttpClientRequest, HttpClientResponse } from 'effect/http';
import { ModelHost } from '@wisp/agent/contract/agent-rpc';
import { subscriptionCallOptions } from '@wisp/agent/models';
import { ChatGPTAuth } from '#/auth';
import { CapabilitySettings } from '#/capabilities';
import { WebSearch } from '#/integrations/search';
import { initialSession, SessionState } from '#/session';
import * as ModelsAccess from '../../src/models/agent-access.ts';
import { ModelConnections } from '../../src/models/connections.ts';
import { ModelRequestError } from '../../src/models/errors.ts';
import { make as makeModelFailures } from '../../src/models/model-failures.ts';
import type { ModelFailuresService } from '../../src/models/model-failures.ts';
import * as ModelTiming from '../../src/models/model-timing.ts';
import { sessionState } from '../session-fixture.ts';

const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const textOf = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === 'Uint8Array' ? new TextDecoder().decode(request.body.body) : '';
const answer = (request: HttpClientRequest.HttpClientRequest, response: Response) =>
  HttpClientResponse.fromWeb(request, response);

/** The agent's model host as the server builds it, over the given ChatGPT and connections. */
const host = (
  failures: ModelFailuresService,
  services: Layer.Layer<ChatGPTAuth | ModelConnections>,
) =>
  ModelsAccess.make(failures).pipe(
    Effect.provide([
      services,
      ModelTiming.layer,
      Layer.succeed(SessionState, sessionState(initialSession())),
      Layer.mock(CapabilitySettings, { agentFile: '', enabled: () => Effect.succeed(true) }),
      Layer.mock(WebSearch, { provider: () => Effect.succeed(undefined) }),
    ]),
  );

/** A `fetch` for the AI SDK that sends each model request to `models`, as the agent's does. */
const fetchFrom =
  (models: ModelHost['Service']): typeof fetch =>
  (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    return request
      .text()
      .then((body) =>
        Effect.runPromise(
          models
            .send({ path: url.pathname + url.search, headers: request.headers, body })
            .pipe(Effect.mapError((error) => error.cause)),
        ),
      );
  };

const unusedConnections = Layer.mock(ModelConnections, {});

it.effect(
  'ChatGPT requests stream privately, keep terminal failures and refuse hidden models',
  () =>
    Effect.gen(function* () {
      const terminal = yield* Ref.make('response.completed');
      const sent = yield* Ref.make<{ url: string; body: Record<string, unknown> }>({
        url: '',
        body: {},
      });
      const auth = Layer.mock(ChatGPTAuth, {
        models: Effect.succeed([{ slug: 'gpt-test', displayName: 'Test', efforts: [] }]),
        authorized: (request) =>
          Effect.gen(function* () {
            yield* Ref.set(sent, { url: request.url, body: decodeRecord(textOf(request)) });
            const last = yield* Ref.get(terminal);
            const events = [
              { type: 'response.created', response: { id: 'r', model: 'gpt-test', created_at: 1 } },
              {
                type: 'response.output_item.added',
                output_index: 0,
                item: { id: 'm', type: 'message', role: 'assistant', content: [] },
              },
              { type: 'response.output_text.delta', item_id: 'm', output_index: 0, delta: 'Hello' },
              ...(last ? [{ type: last, response: {} }] : []),
            ];
            return answer(
              request,
              new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
                headers: { 'content-type': 'text/event-stream' },
              }),
            );
          }),
      });
      const failures = yield* makeModelFailures;
      const models = yield* host(failures, Layer.merge(auth, unusedConnections));
      const provider = createOpenAI({
        apiKey: 'wisp-host',
        baseURL: 'http://wisp-model.invalid/model',
        fetch: fetchFrom(models),
      });
      const stream = Effect.promise(async () => {
        const { stream } = await provider.responses('gpt-test').doStream(
          subscriptionCallOptions({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
            providerOptions: { openai: { store: true, safetyIdentifier: 'eve-session-test' } },
          }),
        );
        const chunks = [];
        for await (const chunk of stream) {
          chunks.push(chunk);
        }
        return chunks;
      });

      let chunks = yield* stream;
      assert.isTrue(chunks.some((c) => c.type === 'text-delta' && c.delta === 'Hello'));
      assert.isTrue(chunks.some((c) => c.type === 'finish' && c.finishReason.unified === 'stop'));
      const { url, body } = yield* Ref.get(sent);
      assert.strictEqual(url, 'https://api.openai.com/v1/responses');
      assert.strictEqual(body.store, false);
      assert.strictEqual(body.stream, true);
      assert.isFalse('safety_identifier' in body);
      yield* Ref.set(terminal, 'response.failed');
      chunks = yield* stream;
      assert.isTrue(chunks.some((c) => c.type === 'finish' && c.finishReason.unified === 'error'));
      yield* Ref.set(terminal, '');
      chunks = yield* stream;
      assert.isTrue(
        chunks.some((c) => c.type === 'finish' && c.finishReason.unified === 'interrupted'),
      );

      // A request that did not ask to stream gets the completed response as JSON.
      yield* Ref.set(terminal, 'response.completed');
      const completed = yield* models.send({
        path: '/model/responses',
        headers: new Headers(),
        body: JSON.stringify({ model: 'gpt-test', input: [] }),
      });
      assert.strictEqual(completed.status, 200);
      assert.strictEqual(completed.headers.get('cache-control'), 'no-store');
      assert.deepStrictEqual(yield* Effect.promise(() => completed.json()), {});

      // Refused before reaching OpenAI, and recorded only for a named session.
      const refuse = (headers: Headers) =>
        Effect.flip(
          models.send({ path: '/model/responses', headers, body: '{"model":"hidden-model"}' }),
        );
      assert.deepStrictEqual(
        (yield* refuse(new Headers())).cause,
        Error('Choose an available model in Wisp > ChatGPT.'),
      );
      assert.strictEqual(yield* failures.since('chatgpt', 0n), undefined);
      yield* refuse(new Headers({ 'x-wisp-session': 'eve-1' }));
      assert.strictEqual(yield* failures.since('eve-1', 0n), 'wisp_rejected');
      assert.deepStrictEqual(
        (yield* Effect.flip(
          models.send({ path: '/model/responses', headers: new Headers(), body: '[]' }),
        )).cause,
        Error('Invalid model request'),
      );
    }),
);

const connection = '00000000-0000-4000-8000-000000000001';
const connectionRequest = {
  path: '/model/connections/' + connection + '/chat/completions',
  headers: new Headers({ 'x-wisp-session': 'eve-1' }),
  body: '{}',
};
const forwarding = (
  forward: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, ModelRequestError, Scope.Scope>,
) =>
  Layer.mock(ModelConnections, {
    forward: () => forward(HttpClientRequest.post('https://provider.example/chat/completions')),
  });
const unusedAuth = Layer.mock(ChatGPTAuth, {});

it.effect('connection requests record the provider status of failures by session', () =>
  Effect.gen(function* () {
    const status = yield* Ref.make(404);
    const failures = yield* makeModelFailures;
    const models = yield* host(
      failures,
      Layer.merge(
        unusedAuth,
        forwarding((request) =>
          Effect.flatMap(Ref.get(status), (code) =>
            code === 0
              ? Effect.fail(new ModelRequestError({ cause: new TypeError('fetch failed') }))
              : Effect.succeed(
                  answer(
                    request,
                    Response.json(
                      { error: { message: 'Private provider error' } },
                      { status: code, headers: { 'retry-after': '3' } },
                    ),
                  ),
                ),
          ),
        ),
      ),
    );
    const refused = yield* models.send(connectionRequest);
    assert.strictEqual(refused.status, 404);
    assert.strictEqual(refused.headers.get('retry-after'), '3');
    assert.strictEqual(yield* failures.since('eve-1', 0n), 'not_found');
    yield* Ref.set(status, 429);
    yield* models.send(connectionRequest);
    assert.strictEqual(yield* failures.since('eve-1', 0n), 'rate_limited');
    yield* Ref.set(status, 0);
    assert.deepStrictEqual(
      (yield* Effect.flip(models.send(connectionRequest))).cause,
      Error('fetch failed'),
    );
    assert.strictEqual(yield* failures.since('eve-1', 0n), 'network');
    assert.strictEqual(yield* failures.since('eve-2', 0n), undefined);
    assert.deepStrictEqual(
      (yield* Effect.flip(models.send({ ...connectionRequest, path: '/model/connections/x' })))
        .cause,
      Error('Invalid connection route.'),
    );
  }),
);

it.effect(
  'a connection stream that breaks after a 200 is recorded and fails the agent’s read',
  () =>
    Effect.gen(function* () {
      const failures = yield* makeModelFailures;
      const models = yield* host(
        failures,
        Layer.merge(
          unusedAuth,
          forwarding((request) =>
            Effect.succeed(
              answer(
                request,
                new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(new TextEncoder().encode('data: {}\n\n'));
                      controller.error(new TypeError('terminated'));
                    },
                  }),
                  { status: 200, headers: { 'content-type': 'text/event-stream' } },
                ),
              ),
            ),
          ),
        ),
      );
      const response = yield* models.send(connectionRequest);
      assert.strictEqual(response.headers.get('content-type'), 'text/event-stream');
      const read = yield* Effect.flip(Effect.tryPromise(() => response.text()));
      assert.instanceOf(read.cause, TypeError);
      assert.strictEqual(yield* failures.since('eve-1', 0n), 'network');
    }),
);

it.effect('cancelling a connection stream releases it and records nothing', () =>
  Effect.gen(function* () {
    const released = yield* Ref.make(false);
    const failures = yield* makeModelFailures;
    const models = yield* host(
      failures,
      Layer.merge(
        unusedAuth,
        forwarding((request) =>
          Effect.acquireRelease(Effect.void, () => Ref.set(released, true)).pipe(
            Effect.as(
              answer(
                request,
                new Response(
                  Stream.toReadableStream(
                    Stream.concat(
                      Stream.make(new TextEncoder().encode('data: {}\n\n')),
                      Stream.never,
                    ),
                  ),
                  { status: 200, headers: { 'content-type': 'text/event-stream' } },
                ),
              ),
            ),
          ),
        ),
      ),
    );
    const response = yield* models.send(connectionRequest);
    const body = response.body;
    assert.isNotNull(body);
    if (body === null) return;
    const reader = body.getReader();
    yield* Effect.promise(() => reader.read());
    yield* Effect.promise(() => reader.cancel());
    yield* Effect.yieldNow;
    assert.isTrue(
      yield* Ref.get(released).pipe(Effect.repeat({ until: (done) => done, times: 100 })),
    );
    assert.strictEqual(yield* failures.since('eve-1', 0n), undefined);
  }),
);
