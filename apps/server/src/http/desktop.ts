// @effect-migrated
import { ByteSize, Context, Effect, Layer, Option, Path, Redacted, Schema } from 'effect';
import type { Types } from 'effect';
import { Mac, SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import {
  HttpEffect,
  HttpIncomingMessage,
  HttpMethod,
  HttpRouter,
  HttpServer,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from 'effect/http';
import { HttpApiBuilder, HttpApiError } from 'effect/http-api';
import { layerHttpServices } from '@effect/platform-node/NodeHttpServer';
import {
  DesktopApi,
  DesktopAuthorization,
  DesktopRequestError,
  DesktopRequestErrors,
} from '@wisp/protocol/desktop-api';
import type { Status } from '@wisp/protocol/desktop';
import { SessionState } from '#/session';
import { write as writeJson } from '#/platform/json-file';
import { isWorking } from '#/chat';
import { errorMessage, refused } from '#/platform/errors';
import type { HostOperationError } from '#/platform/errors';
import * as Loopback from '#/platform/loopback';

/** What the Desktop API reads across the server: the status the desktop polls, and its stop. */
export class DesktopHost extends Context.Service<
  DesktopHost,
  {
    /** The status the desktop polls, read when it asks. */
    readonly status: Effect.Effect<Status, HostOperationError>;
    /** Stops Wisp once the response that asked for it has had time to leave. */
    readonly requestStop: Effect.Effect<void>;
  }
>()('@wisp/server/http/DesktopHost') {}

/** The bearer token of this run of the desktop server, which `desktop.json` hands the Rust host. */
export class DesktopToken extends Context.Service<DesktopToken, Redacted.Redacted<string>>()(
  '@wisp/server/http/DesktopToken',
) {}

/** A new random token: 32 bytes, as hex. */
export const desktopTokenLayer = Layer.effect(
  DesktopToken,
  Effect.map(
    Effect.flatMap(SecureRandom.SecureRandom, (random) => random.randomBytes(32)),
    (bytes) => Redacted.make(Hex.encode(bytes)),
  ),
);

/**
 * The largest body a request may send, in bytes. A connection can save up to
 * 1000 models (about 60 KB for OpenRouter's 400).
 */
const MAX_BODY_BYTES = 512 * 1024;

const forbidden = (body: string) =>
  HttpServerResponse.text(body, { status: 403, contentType: 'text/plain; charset=UTF-8' });

const TOO_LARGE = 'Request is too large';

const tooLarge = HttpServerResponse.jsonUnsafe({ error: TOO_LARGE }, { status: 400 });

const encoder = new TextEncoder();

/**
 * The refusal for a request without the session's token, from a browser
 * page, or with a body over the limit, in that order; none when it may go on.
 */
const refusal = (
  request: HttpServerRequest.HttpServerRequest,
  expected: Uint8Array,
): Option.Option<HttpServerResponse.HttpServerResponse> => {
  // The whole header, as the Rust host sends it: `Bearer <token>`.
  const supplied = encoder.encode(request.headers['authorization'] ?? '');
  if (!Mac.timingSafeEqual(supplied, expected)) {
    return Option.some(forbidden('Forbidden'));
  }
  if (request.headers['origin']) {
    return Option.some(forbidden('Browser origins are not allowed'));
  }
  const length = request.headers['content-length'];
  if (
    HttpMethod.hasBody(request.method) &&
    length !== undefined &&
    request.headers['transfer-encoding'] === undefined &&
    Number.parseInt(length, 10) > MAX_BODY_BYTES
  ) {
    return Option.some(tooLarge);
  }
  return Option.none();
};

const expectedHeader = Effect.gen(function* () {
  return encoder.encode('Bearer ' + Redacted.value(yield* DesktopToken));
});

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, 'cache-control', 'no-store')),
);

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** A request part that did not decode, as opposed to a reply the server could not encode. */
const isRequestError = (error: unknown): error is HttpApiError.HttpApiSchemaError =>
  HttpApiError.HttpApiSchemaError.is(error) &&
  error.kind !== 'Body' &&
  error.kind !== 'ResponseHeaders';

/**
 * The refusal for a request that did not decode: a body that is not JSON is
 * malformed, and anything else says what the schema expected.
 */
const requestRefused = Effect.fnUntraced(function* (error: HttpApiError.HttpApiSchemaError) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* Effect.orElseSucceed(request.text, () => '');
  return error.kind === 'Payload' && Option.isNone(parseJson(text))
    ? new DesktopRequestError({ message: 'Malformed JSON in request body' })
    : refused(error.cause);
});

/** The body reader gave up on a body over the limit, which a missing `content-length` let through. */
const isBodyTooLarge = (defect: unknown) =>
  HttpServerError.isHttpServerError(defect) &&
  defect.reason._tag === 'RequestParseError' &&
  defect.reason.reason === 'BodyTooLarge';

/**
 * The refusal for a body the contract has no payload for, which the router
 * answers with a text 415. Only JSON is read; Hono read any other type as `{}`.
 */
const refuseUnsupportedBody = Effect.fnUntraced(function* (
  response: HttpServerResponse.HttpServerResponse,
) {
  if (response.status !== 415) {
    return response;
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const mediaType = (request.headers['content-type'] ?? '').split(';', 1).join('').trim();
  return yield* new DesktopRequestError({
    message: `Unsupported content-type: ${mediaType.toLowerCase()}`,
  });
});

/**
 * A reply the server built that fails its own schema is the server's fault, so
 * it answers 500 with a message the Rust host shows, and logs what failed.
 * Hono sent such a reply and the webview rejected it.
 */
const refuseInvalidReply = (error: HttpApiError.HttpApiSchemaError) =>
  Effect.logError('Wisp built a reply that does not match its schema').pipe(
    Effect.annotateLogs({
      event: 'desktop.reply_invalid',
      kind: error.kind,
      error: errorMessage(error.cause),
    }),
    Effect.as(
      HttpServerResponse.jsonUnsafe(
        { error: 'Wisp could not build a valid reply' },
        { status: 500 },
      ),
    ),
  );

/** The Desktop API's security and error middleware, on the session's token. */
export const desktopMiddlewareLayer = Layer.mergeAll(
  Layer.effect(
    DesktopAuthorization,
    Effect.map(expectedHeader, (expected) =>
      DesktopAuthorization.of({
        bearer: (httpEffect) =>
          Effect.gen(function* () {
            const response = refusal(yield* HttpServerRequest.HttpServerRequest, expected);
            if (Option.isSome(response)) {
              return response.value;
            }
            yield* noStore;
            return yield* httpEffect.pipe(
              Effect.provideService(
                HttpIncomingMessage.MaxBodySize,
                ByteSize.bytes(MAX_BODY_BYTES),
              ),
            );
          }),
      }),
    ),
  ),
  Layer.succeed(DesktopRequestErrors, (httpEffect) =>
    httpEffect.pipe(
      Effect.flatMap(refuseUnsupportedBody),
      Effect.catch(
        (
          error,
        ): Effect.Effect<
          HttpServerResponse.HttpServerResponse,
          Types.unhandled | DesktopRequestError,
          HttpServerRequest.HttpServerRequest
        > => {
          if (isRequestError(error)) {
            return Effect.flatMap(requestRefused(error), Effect.fail);
          }
          return HttpApiError.HttpApiSchemaError.is(error)
            ? refuseInvalidReply(error)
            : Effect.fail(error);
        },
      ),
      // A handler that fails unexpectedly answers with its message, as every refusal does.
      Effect.catchDefect((defect) =>
        Effect.fail(
          isBodyTooLarge(defect)
            ? new DesktopRequestError({ message: TOO_LARGE })
            : refused(defect),
        ),
      ),
    ),
  ),
);

const statusHandlers = HttpApiBuilder.group(
  DesktopApi,
  'status',
  Effect.fnUntraced(function* (handlers) {
    const host = yield* DesktopHost;
    return handlers.handleAll({
      read: () => host.status.pipe(Effect.mapError(refused)),
    });
  }),
);

const lifecycleHandlers = HttpApiBuilder.group(
  DesktopApi,
  'lifecycle',
  Effect.fnUntraced(function* (handlers) {
    const host = yield* DesktopHost;
    const session = yield* SessionState;
    return handlers.handleAll({
      stop: () =>
        Effect.gen(function* () {
          if ((yield* session.get).chats.some(isWorking)) {
            return yield* new DesktopRequestError({
              message: 'Wait for the active turn before stopping Wisp',
            });
          }
          yield* host.requestStop;
          return { ok: true } as const;
        }),
    });
  }),
);

/** Any other method and path: refused like an API request, then unknown. */
const unknownRequest = HttpRouter.add(
  '*',
  '*',
  Effect.gen(function* () {
    const refused = refusal(yield* HttpServerRequest.HttpServerRequest, yield* expectedHeader);
    return Option.getOrElse(refused, () =>
      HttpServerResponse.jsonUnsafe(
        { error: 'Unknown desktop request' },
        { status: 404, headers: { 'cache-control': 'no-store' } },
      ),
    );
  }),
);

const Identity = Schema.Struct({ port: Schema.Int, token: Schema.String, pid: Schema.Int });

/** Tells the Rust host where the server listens and its token, in `<runtime>/desktop.json`. */
const identityLayer = (runtime: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { address } = yield* HttpServer.HttpServer;
      const token = yield* DesktopToken;
      yield* writeJson(path.join(runtime, 'desktop.json'), Identity, {
        port: address._tag === 'UnixPathAddress' ? 0 : address.port,
        token: Redacted.value(token),
        pid: process.pid,
      });
    }),
  );

export interface DesktopServerOptions {
  /** The folder that holds `desktop.json`. */
  readonly runtime: string;
  /** The port to listen on; another free one when it is taken. */
  readonly port: number;
}

/**
 * The Desktop API on 127.0.0.1, with `desktop.json` written once it serves.
 * Each domain's handlers, the middleware and the token are provided by the
 * caller; closing the layer stops the server.
 */
export const desktopServerLayer = (options: DesktopServerOptions) =>
  identityLayer(options.runtime).pipe(
    Layer.provide(
      HttpRouter.serve(
        Layer.mergeAll(
          HttpApiBuilder.layer(DesktopApi).pipe(Layer.provide([statusHandlers, lifecycleHandlers])),
          unknownRequest,
        ),
        { disableLogger: true, disableListenLog: true },
      ),
    ),
    Layer.provide([
      Loopback.layer({ port: options.port, fallbackToFreePort: true, shutdown: 'immediate' }),
      layerHttpServices,
    ]),
  );
