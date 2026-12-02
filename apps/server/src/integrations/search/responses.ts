// @effect-migrated
import { Effect, Option, Predicate, Schema, Stream } from 'effect';
import type { Duration } from 'effect';
import { HttpClientRequest } from 'effect/http';
import type { HttpClientError, HttpClientResponse } from 'effect/http';
import { safeErrorMessage } from '#/platform/errors';
import { completedResponse } from '#/platform/response-stream';
import { ChatGPTAuth } from '#/auth';

const RESPONSES = 'https://api.openai.com/v1/responses';
/** The message `fetch` gives a request whose deadline passed. */
const TIMED_OUT = 'The operation was aborted due to timeout';

/**
 * A web search through ChatGPT returned no answer. `message` is the reason
 * the agent is shown, after `safeErrorMessage`.
 */
export class ResponsesSearchError extends Schema.TaggedError<ResponsesSearchError>()(
  'ResponsesSearchError',
  { message: Schema.String },
) {}

/**
 * An optional field that is dropped, rather than rejected, when it is not a
 * `schema`. ChatGPT's answers were read field by field before, ignoring a field
 * of an unexpected type.
 */
const lenient = <S extends Schema.Top>(schema: S) =>
  Schema.optional(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

const Source = Schema.Struct({ url: lenient(Schema.String), title: lenient(Schema.String) });
const Annotation = Schema.Struct({
  type: lenient(Schema.String),
  url: lenient(Schema.String),
  title: lenient(Schema.String),
});
const OutputItem = Schema.Struct({
  type: lenient(Schema.String),
  action: lenient(
    Schema.Struct({ url: lenient(Schema.String), sources: lenient(Schema.Array(Source)) }),
  ),
  content: lenient(
    Schema.Array(
      Schema.Struct({
        text: lenient(Schema.String),
        annotations: lenient(Schema.Array(Annotation)),
      }),
    ),
  ),
});
/** The parts of a completed Responses API answer that web search reads. */
export const SearchResponse = Schema.Struct({ output: lenient(Schema.Array(OutputItem)) });
export type SearchResponse = typeof SearchResponse.Type;
const decodeSearchResponse = Schema.decodeUnknownOption(SearchResponse);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const failed = (message: string) => new ResponsesSearchError({ message });
const errorText = (error: unknown) => (Predicate.isError(error) ? error.message : 'Search failed');
// Keeps what the transport failed with, as the agent saw before.
const readFailed = (error: HttpClientError.HttpClientError) =>
  failed(
    error.reason._tag === 'EmptyBodyError'
      ? 'ChatGPT returned no response.'
      : errorText(error.cause ?? error),
  );

/**
 * The reason ChatGPT gave for refusing a request: its `{error: {message}}`
 * or a subscription's `{detail}`, sanitized, else `fallback`.
 */
const refusal = (response: HttpClientResponse.HttpClientResponse, fallback: string) =>
  response.text.pipe(
    Effect.map((text) => {
      const body = Option.getOrUndefined(decodeJson(text));
      const error = Predicate.hasProperty(body, 'error') ? body.error : undefined;
      const message = Predicate.hasProperty(error, 'message') ? error.message : undefined;
      const detail = Predicate.hasProperty(body, 'detail') ? body.detail : undefined;
      const reason = message ?? detail;
      return Predicate.isString(reason) ? safeErrorMessage(reason) : fallback;
    }),
    Effect.orElseSucceed(() => fallback),
  );

/**
 * Sends a streamed web search request to ChatGPT's Responses API with the
 * active account and returns its completed answer. Fails with `fallback`
 * when ChatGPT refuses without a reason.
 */
export const searchResponses = Effect.fnUntraced(function* (
  body: Readonly<Record<string, unknown>>,
  fallback: string,
) {
  const auth = yield* ChatGPTAuth;
  const request = HttpClientRequest.post(RESPONSES).pipe(
    HttpClientRequest.bodyText(JSON.stringify(body), 'application/json'),
  );
  const response = yield* auth.authorized(request).pipe(
    Effect.catchTags({
      ChatGPTRequestError: (error) => Effect.fail(failed(errorText(error.cause))),
      ChatGPTAuthError: (error) => Effect.fail(failed(error.message)),
      SecretVaultError: (error) => Effect.fail(failed(error.message)),
    }),
  );
  if (response.status < 200 || response.status >= 300) {
    return yield* failed(yield* refusal(response, fallback));
  }
  // A transport failure keeps its own text; the stream's other failures say how it ended.
  const completed = yield* completedResponse(
    response.stream.pipe(Stream.mapError(readFailed)),
  ).pipe(Effect.catchTag('ResponseStreamError', (error) => Effect.fail(failed(error.message))));
  return Option.getOrElse(decodeSearchResponse(completed), (): SearchResponse => ({}));
}, Effect.scoped);

/** Fails like a `fetch` whose deadline passed when `effect` takes longer than `duration`. */
export const withDeadline =
  (duration: Duration.Input) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(effect, {
      duration,
      orElse: () => Effect.fail(failed(TIMED_OUT)),
    });
