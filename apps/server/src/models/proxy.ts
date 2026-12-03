// @effect-migrated
import { Cause, Clock, Effect, Exit, Option, Predicate, Schema, Scope, Stream } from 'effect';
import { HttpClientRequest } from 'effect/http';
import type { Headers, HttpClientError, HttpClientResponse } from 'effect/http';
import { ChatGPTAuth } from '#/auth';
import { ModelConnections } from './connections.ts';
import { ModelProxyFailure, thrownFailureKind } from './model-failures.ts';
import type { ModelFailureKind } from '#/telemetry';
import { refusalReason } from './model-errors.ts';
import { ModelTiming } from './model-timing.ts';
import { completedResponse } from '#/platform/response-stream';

/** A request the agent's AI SDK sent to a model route, as the proxy reads it. */
export interface ModelRequest {
  /** `/model/responses`, or `/model/connections/<id>/<provider path>` with its query. */
  readonly path: string;
  readonly headers: Headers.Headers;
  readonly body: string;
}

/**
 * The provider's answer as the proxy sends it on: its status, the headers the
 * agent reads, and its body as it streams. The body holds the provider's
 * response open until it ends, breaks or stops.
 */
export interface ModelReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Stream.Stream<Uint8Array, ModelStreamBroken>;
}

/** A reply's body broke after the provider answered; `cause` is what the transport failed with. */
export class ModelStreamBroken extends Schema.TaggedError<ModelStreamBroken>()(
  'ModelStreamBroken',
  { cause: Schema.Defect() },
) {}

const MAX_REQUEST_LENGTH = 8 * 1024 * 1024;
/** How long a model request may take, its streamed body included. */
const REQUEST_TIMEOUT = 180_000;
/** Why a request that ran past `REQUEST_TIMEOUT` failed, as the player and the model read it. */
const TIMED_OUT = 'The AI did not finish its answer within ' + REQUEST_TIMEOUT / 1000 + ' seconds.';
const CHATGPT_RESPONSES = 'https://api.openai.com/v1/responses';

/** What a request failed with, as the Promise adapters around the services rejected. */
const thrown = (error: unknown): unknown =>
  (Predicate.isTagged(error, 'ChatGPTRequestError') ||
    Predicate.isTagged(error, 'ModelRequestError')) &&
  Predicate.hasProperty(error, 'cause')
    ? error.cause
    : error;

/**
 * The message the agent reads for a request the proxy could not send, with
 * why it failed: `kind`, or what `thrownFailureKind` makes of the error.
 */
const refusal = (error: unknown, kind: ModelFailureKind | undefined = thrownFailureKind(error)) =>
  new ModelProxyFailure({
    message: error instanceof Error ? error.message : 'Model request failed',
    kind,
  });

/** What reading a response's body failed with, as `fetch` reported it. */
const bodyFailure = (error: HttpClientError.HttpClientError | Cause.TimeoutError): unknown =>
  Cause.isTimeoutError(error) ? error : (error.cause ?? error);

const isOk = (response: HttpClientResponse.HttpClientResponse) =>
  response.status >= 200 && response.status < 300;

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const asRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const encoder = new TextEncoder();

/** The time left of a request that started at `started`, in milliseconds. */
const remaining = (started: number) =>
  Effect.map(Clock.currentTimeMillis, (now) => Math.max(0, started + REQUEST_TIMEOUT - now));

/** Fails `effect` once the request that started at `started` runs out of time. */
const within =
  (started: number) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(remaining(started), (duration) =>
      Effect.timeoutOrElse(effect, {
        duration,
        orElse: () => Effect.fail(new Cause.TimeoutError(TIMED_OUT)),
      }),
    );

/**
 * A provider's body, which fails once the request runs out of time with what
 * the transport failed with, or the deadline's `TimeoutError`.
 */
const body = (response: HttpClientResponse.HttpClientResponse, started: number) =>
  response.stream.pipe(
    Stream.interruptWhen(
      Effect.flatMap(remaining(started), Effect.sleep).pipe(
        Effect.andThen(Effect.fail(new Cause.TimeoutError(TIMED_OUT))),
      ),
    ),
    Stream.mapError((error) => new ModelStreamBroken({ cause: bodyFailure(error) })),
  );

/** The headers the agent reads of a provider's answer, with its `retry-after`. */
const replyHeaders = (
  response: HttpClientResponse.HttpClientResponse,
  contentType: string,
): ModelReply['headers'] => {
  const headers = { 'content-type': contentType, 'cache-control': 'no-store' };
  const retryAfter = response.headers['retry-after'];
  return retryAfter === undefined ? headers : { ...headers, 'retry-after': retryAfter };
};

/**
 * A failed ChatGPT response as the AI SDK reads it: `{error: {message}}` with
 * the reason ChatGPT gave, redacted, and its status and `retry-after`. A body
 * that gives no reason in text goes on as it came.
 */
const failedReply = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.map(response.arrayBuffer, (buffer): ModelReply => {
    const bytes = new Uint8Array(buffer);
    return Option.match(refusalReason(new TextDecoder().decode(bytes)), {
      onNone: () => ({
        status: response.status,
        headers: replyHeaders(response, response.headers['content-type'] || 'application/json'),
        body: Stream.make(bytes),
      }),
      onSome: (message) => ({
        status: response.status,
        headers: replyHeaders(response, 'application/json'),
        body: Stream.make(encoder.encode(JSON.stringify({ error: { message } }))),
      }),
    });
  });

/**
 * Opens a reply in a scope of its own, which the reply's body closes when it
 * ends, breaks or stops. A reply that fails to open closes it at once.
 */
const owned = <E, R>(open: Effect.Effect<ModelReply, E, R>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const reply = yield* open.pipe(
      Scope.provide(scope),
      Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
    );
    return { ...reply, body: reply.body.pipe(Stream.ensuring(Scope.close(scope, Exit.void))) };
  });

/**
 * Sends a Responses request to ChatGPT with the player's subscription: the
 * model must be one the account offers, the response is never stored, and a
 * request that did not ask to stream gets the completed response as JSON.
 */
export const proxyChatGPT = Effect.fn('ModelProxy.chatGPT')(function* (request: ModelRequest) {
  const auth = yield* ChatGPTAuth;
  return yield* owned(
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const sent = yield* Effect.gen(function* () {
        if (request.body.length > MAX_REQUEST_LENGTH) {
          return yield* new ModelProxyFailure({
            message: 'Model request is too large',
            kind: 'wisp_rejected',
          });
        }
        const json = yield* decodeJson(request.body).pipe(
          // The AI SDK always sends JSON; anything else is as invalid as JSON of another shape.
          Effect.mapError(
            () =>
              new ModelProxyFailure({ message: 'Invalid model request', kind: 'wisp_rejected' }),
          ),
        );
        const body = Option.getOrUndefined(asRecord(json));
        if (!body || !Predicate.isString(body.model)) {
          return yield* new ModelProxyFailure({
            message: 'Invalid model request',
            kind: 'wisp_rejected',
          });
        }
        const { model } = body;
        if (!(yield* auth.models).some((m) => m.slug === model)) {
          return yield* new ModelProxyFailure({
            message: 'Choose an available model in Wisp > ChatGPT.',
            kind: 'wisp_rejected',
          });
        }
        const upstream = { ...body, store: false, stream: true };
        const timing = yield* Clock.monotonicTimeNanos;
        const response = yield* auth.authorized(
          HttpClientRequest.post(CHATGPT_RESPONSES).pipe(
            HttpClientRequest.bodyText(JSON.stringify(upstream), 'application/json'),
          ),
        );
        return { response, upstream, streaming: body.stream === true, timing };
      }).pipe(
        within(started),
        Effect.mapError((error) =>
          Predicate.isTagged(error, 'ModelProxyFailure') ? error : refusal(thrown(error)),
        ),
      );
      const { response, upstream, streaming } = sent;
      if (!isOk(response)) {
        return yield* failedReply(response).pipe(
          within(started),
          Effect.mapError((error) => {
            const failure = bodyFailure(error);
            const kind = thrownFailureKind(failure);
            return refusal(failure, kind === 'network' || kind === 'timeout' ? kind : undefined);
          }),
        );
      }
      if (isOk(response) && !streaming) {
        const completed = yield* completedResponse(response.stream).pipe(
          within(started),
          Effect.mapError((error) =>
            Predicate.isTagged(error, 'ResponseStreamError') ? error : bodyFailure(error),
          ),
          Effect.mapError((error) => {
            const kind = thrownFailureKind(error);
            return refusal(error, kind === 'network' || kind === 'timeout' ? kind : undefined);
          }),
        );
        return {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          body: Stream.make(encoder.encode(JSON.stringify(completed))),
        } satisfies ModelReply;
      }
      // Observes the stream's timing and cache use without logging its content.
      const modelTiming = yield* ModelTiming;
      const observed = yield* modelTiming.observe(upstream, sent.timing);
      return {
        status: response.status,
        headers: {
          'content-type': response.headers['content-type'] || 'application/json',
          'cache-control': 'no-store',
        },
        body: observed(body(response, started)),
      } satisfies ModelReply;
    }),
  );
});

/**
 * Sends a request for a connection's model to its provider with the
 * connection's key, as `ModelConnections.forward` allows it.
 */
export const proxyConnection = Effect.fn('ModelProxy.connection')(function* (
  request: ModelRequest,
) {
  const connections = yield* ModelConnections;
  const route = /^\/model\/connections\/([0-9a-f-]{36})(\/.*)$/i.exec(request.path);
  const [, connection, path] = route ?? [];
  if (connection === undefined || path === undefined) {
    return yield* new ModelProxyFailure({ message: 'Invalid connection route.' });
  }
  if (request.body.length > MAX_REQUEST_LENGTH) {
    return yield* new ModelProxyFailure({ message: 'Model request is too large.' });
  }
  return yield* owned(
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const response = yield* connections
        .forward({ connection, path, body: request.body, headers: request.headers })
        .pipe(
          within(started),
          Effect.mapError((error) => refusal(thrown(error))),
        );
      return {
        status: response.status,
        headers: replyHeaders(response, response.headers['content-type'] || 'application/json'),
        body: body(response, started),
      } satisfies ModelReply;
    }),
  );
});

/** Sends a model request on to the route it names. */
export const proxyModel = (
  request: ModelRequest,
): Effect.Effect<ModelReply, ModelProxyFailure, ChatGPTAuth | ModelConnections | ModelTiming> =>
  request.path === '/model/responses' || request.path.startsWith('/model/responses?')
    ? proxyChatGPT(request)
    : proxyConnection(request);
