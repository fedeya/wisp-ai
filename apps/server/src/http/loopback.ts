// @effect-migrated allow=nodeIoImports: NodeHttpServer serves the Node server it is given
// oxlint-disable-next-line no-restricted-imports -- NodeHttpServer takes a node:http server
import { createServer } from 'node:http';
import { Effect, Layer, Predicate } from 'effect';
import { HttpServer } from 'effect/http';
import { make as makeNodeHttpServer } from '@effect/platform-node/NodeHttpServer';
import type { ServeError } from 'effect/http/HttpServerError';

const listen = (port: number) =>
  makeNodeHttpServer(() => createServer(), {
    port,
    host: '127.0.0.1',
    // Closing ends the requests still open at once, as the listener did before.
    disablePreemptiveShutdown: true,
  });

const addressInUse = (error: ServeError) =>
  Predicate.hasProperty(error.cause, 'code') && error.cause.code === 'EADDRINUSE';

/**
 * An HTTP server on 127.0.0.1 at `preferredPort`, or on a free port when
 * another process holds that one. Closing the layer's scope closes it.
 */
export const listener = (preferredPort: number) =>
  Layer.effect(
    HttpServer.HttpServer,
    listen(preferredPort).pipe(
      Effect.catchTag('ServeError', (error) =>
        preferredPort !== 0 && addressInUse(error) ? listen(0) : Effect.fail(error),
      ),
    ),
  );
