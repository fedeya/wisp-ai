// @effect-migrated allow=effectPromises: the adapter from the Promise of Tauri's `bridge_request` command to HttpClient
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { DesktopWebviewApi } from '@wisp/protocol/desktop-api';
import { bridgeRequest } from './bridge-request';

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const textDecoder = new TextDecoder();

/** The JSON a request carries, or none; the client only sends JSON bodies. */
const requestBody = (request: HttpClientRequest.HttpClientRequest) => {
  const { body } = request;
  if (body._tag === 'Empty') return Effect.succeed(Option.none());
  if (body._tag !== 'Uint8Array') {
    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.EncodeError({
          request,
          description: 'The bridge takes JSON bodies only',
        }),
      }),
    );
  }
  return decodeJson(body.text ?? textDecoder.decode(body.body)).pipe(
    Effect.map(Option.some),
    Effect.mapError(
      (cause) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.EncodeError({ request, cause }),
        }),
    ),
  );
};

/**
 * An `HttpClient` whose requests go through the Rust host's `bridge_request`
 * command, which adds the token and sends them to the bridge. A reply comes
 * back as a 200 with its JSON; a refusal fails the request with what the
 * command rejected with, the bridge's message.
 */
export const bridgeHttpClient = HttpClient.make((request, url) =>
  Effect.gen(function* () {
    const body = yield* requestBody(request);
    const reply = yield* Effect.tryPromise({
      try: () => bridgeRequest(url.pathname, Option.getOrUndefined(body)),
      catch: (cause) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause }),
        }),
    });
    return HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } }),
    );
  }),
);

/** The typed client of the webview's part of the Desktop API. */
export type BridgeClient = HttpApiClient.ForApi<typeof DesktopWebviewApi>;

/** The Desktop API as the webview calls it, through the Rust host. */
export class Bridge extends Context.Service<Bridge, BridgeClient>()('@wisp/desktop/api/Bridge') {}

export const layer = Layer.effect(
  Bridge,
  HttpApiClient.makeWith(DesktopWebviewApi, {
    httpClient: bridgeHttpClient,
    baseUrl: 'http://bridge.invalid',
  }),
);
