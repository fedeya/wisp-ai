// @effect-migrated
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer } from 'effect';
import { HttpServer } from 'effect/http';
import * as Loopback from '../../src/platform/loopback.ts';

const portOf = (server: HttpServer.HttpServer['Service']) =>
  server.address._tag === 'UnixPathAddress' ? 0 : server.address.port;

it.effect('listens on a free loopback port when the preferred one is taken', () =>
  Effect.gen(function* () {
    const taken = portOf(
      Context.get(yield* Layer.build(Loopback.layer({ port: 0 })), HttpServer.HttpServer),
    );
    const fallback = Context.get(
      yield* Layer.build(Loopback.layer({ port: taken, fallbackToFreePort: true })),
      HttpServer.HttpServer,
    );
    expect(fallback.address).toMatchObject({ _tag: 'InetAddressV4' });
    expect(String(fallback.address)).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(portOf(fallback)).not.toBe(taken);
    expect(portOf(fallback)).toBeGreaterThan(0);
  }).pipe(Effect.scoped),
);

it.effect('fails when the port is taken and no fallback was asked for', () =>
  Effect.gen(function* () {
    const taken = portOf(
      Context.get(yield* Layer.build(Loopback.layer({ port: 0 })), HttpServer.HttpServer),
    );
    const error = yield* Loopback.make({ port: taken }).pipe(Effect.flip);
    expect(error._tag).toBe('ServeError');
  }).pipe(Effect.scoped),
);
