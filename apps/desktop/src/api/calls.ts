// @effect-migrated allow=effectPromises: the one adapter from the native host's and Tauri's Promises to Effect
import { listen } from '@tauri-apps/api/event';
import type { NativeCommand } from '@wisp/protocol/native-commands';
import type { DesktopRequestError } from '@wisp/protocol/desktop-api';
import { Effect, Option, Queue, Schema, Stream } from 'effect';
import { HttpClientError } from 'effect/http';
import { Server } from './server';
import type { ServerClient } from './server';
import { desktop } from './desktop';

/**
 * A server or native call that rejected: with the server's or the host's
 * message, or because its reply failed to decode.
 */
export class DesktopCallError extends Schema.TaggedError<DesktopCallError>()('DesktopCallError', {
  /** What the call rejected with, as is: the UI shows it the way it always has. */
  cause: Schema.Defect(),
}) {}

/** What the call rejected with, as text (`Error: …` for an `Error`). */
export const rejectionText = (error: DesktopCallError) => String(error.cause);

/** The rejection's message as the UI shows it, without an `Error: ` prefix. */
export const failureMessage = (error: DesktopCallError) =>
  rejectionText(error).replace(/^Error: /, '');

const attempt = <A>(start: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: start, catch: (cause) => new DesktopCallError({ cause }) });

/** How a server request fails: the Rust host refused it, or a payload or reply did not fit its schema. */
export type ServerFailure =
  | HttpClientError.HttpClientError
  | Schema.SchemaError
  | DesktopRequestError;

/**
 * A failed server request with what it rejected with as the UI always saw
 * it: the Rust host's message when it refused the call, else the error itself.
 */
const callError = (failure: ServerFailure) =>
  new DesktopCallError({
    cause:
      HttpClientError.isHttpClientError(failure) && failure.reason._tag === 'TransportError'
        ? failure.reason.cause
        : failure,
  });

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
