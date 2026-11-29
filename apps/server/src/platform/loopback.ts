// @effect-migrated allow=nodeIoImports: NodeHttpServer serves the Node server it is given
// oxlint-disable-next-line no-restricted-imports -- NodeHttpServer takes a node:http server
import { createServer } from 'node:http';
import { Effect, Layer, Predicate } from 'effect';
import { HttpServer } from 'effect/http';
import { make as makeNodeHttpServer } from '@effect/platform-node/NodeHttpServer';
import type { ServeError } from 'effect/http/HttpServerError';

/** Limits for a server that faces short-lived, untrusted requests. */
export interface Timeouts {
  readonly headersTimeout: number;
  readonly requestTimeout: number;
  readonly maxConnections: number;
}

/**
 * How closing the scope treats requests still open:
 * - `graceful`: the server's own shutdown, which waits for them.
 * - `immediate`: ends them at once.
 * - `drop`: destroys every connection before the server closes.
 */
export type Shutdown = 'graceful' | 'immediate' | 'drop';

export interface Options {
  /** The port to listen on; 0 lets the operating system pick one. */
  readonly port: number;
  /** Listen on a free port instead when `port` is taken. */
  readonly fallbackToFreePort?: boolean;
  readonly timeouts?: Timeouts;
  readonly shutdown?: Shutdown;
}

const addressInUse = (error: ServeError) =>
  Predicate.hasProperty(error.cause, 'code') && error.cause.code === 'EADDRINUSE';

const listen = Effect.fnUntraced(function* (port: number, options: Options) {
  const { timeouts } = options;
  const node = createServer(
    timeouts === undefined
      ? {}
      : { headersTimeout: timeouts.headersTimeout, requestTimeout: timeouts.requestTimeout },
  );
  if (timeouts !== undefined) {
    node.maxConnections = timeouts.maxConnections;
  }
  const server = yield* makeNodeHttpServer(() => node, {
    port,
    host: '127.0.0.1',
    disablePreemptiveShutdown: options.shutdown === 'immediate',
  });
  if (options.shutdown === 'drop') {
    // Added after the server's own finalizer, so it runs first.
    yield* Effect.addFinalizer(() => Effect.sync(() => node.closeAllConnections()));
  }
  return server;
});

/**
 * An HTTP server on 127.0.0.1 that lives as long as the current scope. When
 * `fallbackToFreePort` is set and `port` is taken, it listens on a free port.
 */
export const make = (options: Options) =>
  listen(options.port, options).pipe(
    Effect.catchTag('ServeError', (error) =>
      options.fallbackToFreePort === true && options.port !== 0 && addressInUse(error)
        ? listen(0, options)
        : Effect.fail(error),
    ),
  );

/** The same server as a layer; closing the layer's scope closes it. */
export const layer = (options: Options) => Layer.effect(HttpServer.HttpServer, make(options));
