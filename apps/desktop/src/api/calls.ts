// @effect-migrated allow=effectPromises: the one adapter from the native host's and Tauri's Promises to Effect
import { listen } from '@tauri-apps/api/event';
import type { NativeCommand } from '@wisp/protocol/native-commands';
import { DesktopRequestError } from '@wisp/protocol/desktop-api';
import { Effect, Option, Queue, Schema, Stream } from 'effect';
import { HttpClientError } from 'effect/http';
import { Server } from './server';
import type { ServerClient } from './server';
import { desktop } from './desktop';

/**
 * The native host, or Tauri under it, rejected a call: a native command, a
 * server request the Rust host forwards, or a host event registration.
 */
export class HostCallFailed extends Schema.TaggedError<HostCallFailed>()('HostCallFailed', {
  /**
   * What the call rejected with, as text: the Rust host's message, or
   * `Error: …` for an `Error`, the way the UI has always shown it.
   */
  message: Schema.String,
}) {}

/** How a server request fails: the Rust host refused it, or a payload or reply did not fit its schema. */
export type ServerFailure =
  | HttpClientError.HttpClientError
  | Schema.SchemaError
  | DesktopRequestError;

/**
 * How a server or native call fails: the host rejected it (with the Rust
 * host's message), the server refused the request, or a payload or reply did
 * not fit its schema.
 */
export type DesktopCallError = HostCallFailed | ServerFailure;

/** What the call rejected with, as text (`Error: …` for an `Error`). */
export const rejectionText = (error: DesktopCallError) =>
  error._tag === 'HostCallFailed' ? error.message : String(error);

/** The rejection's message as the UI shows it, without an `Error: ` prefix. */
export const failureMessage = (error: DesktopCallError) =>
  rejectionText(error).replace(/^Error: /, '');

/**
 * A failed server request as the UI always saw it: the Rust host's message
 * when it refused the call, else the error itself.
 */
const callError = (failure: ServerFailure): DesktopCallError =>
  HttpClientError.isHttpClientError(failure) && failure.reason._tag === 'TransportError'
    ? new HostCallFailed({ message: String(failure.reason.cause) })
    : failure;

/**
 * What a Promise API rejects with for a failed call, as it always has: the
 * host's message as it came, or the typed error itself.
 */
export const rejection = (error: DesktopCallError) =>
  error._tag === 'HostCallFailed' ? error.message : error;

/** What a Promise call rejected with: a typed failure as it is, anything else as the host's rejection. */
const rejected = (cause: unknown): DesktopCallError =>
  Schema.isSchemaError(cause) ||
  cause instanceof DesktopRequestError ||
  HttpClientError.isHttpClientError(cause)
    ? callError(cause)
    : new HostCallFailed({ message: String(cause) });

const attempt = <A>(start: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: start, catch: rejected });

/** Typed server requests on `client`, such as `call((client) => client.status.read())`. */
export const serverCallWith =
  (client: ServerClient) =>
  <A, E extends ServerFailure>(request: (client: ServerClient) => Effect.Effect<A, E>) =>
    request(client).pipe(Effect.mapError(callError));

/** A typed server request, such as `serverCall((client) => client.status.read())`. */
export const serverCall = Effect.fnUntraced(function* <A, E extends ServerFailure>(
  request: (client: ServerClient) => Effect.Effect<A, E>,
) {
  return yield* serverCallWith(yield* Server)(request);
});

/**
 * Decodes what the player entered with a request's payload schema, as the
 * server decodes it, so the request sends trimmed values and defaults.
 */
export const entered = <S extends Schema.Codec<unknown, unknown>>(schema: S, input: S['Encoded']) =>
  Schema.decodeEffect(schema)(input);

/** A native host command, with its reply decoded by `desktop`. */
export const nativeCall = <C extends NativeCommand>(...command: Parameters<typeof desktop<C>>) =>
  attempt(() => desktop(...command));

/** A Promise a component hands the store, such as the action it runs while busy. */
export const promised = (action: () => PromiseLike<unknown>) => Effect.asVoid(attempt(action));

/**
 * Listens to a host event for as long as the scope is open and streams its
 * payloads; a payload of another shape is dropped. Closing the scope removes
 * the listener, including one whose registration finishes afterwards.
 */
export const hostEvents = Effect.fnUntraced(function* <A>(
  event: string,
  payload: Schema.Decoder<A>,
) {
  const decode = Schema.decodeUnknownOption(payload);
  const received = yield* Queue.unbounded<A>();
  yield* Effect.acquireRelease(
    attempt(() =>
      listen<unknown>(event, (message) =>
        Option.map(decode(message.payload), (value) => Queue.offerUnsafe(received, value)),
      ),
    ),
    (stop) => Effect.sync(stop),
  );
  return Stream.fromQueue(received);
});
