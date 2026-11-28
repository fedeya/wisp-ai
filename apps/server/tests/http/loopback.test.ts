// @effect-migrated
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer } from 'effect';
import { HttpServer } from 'effect/http';
import { listener } from '../../src/http/loopback.ts';

const portOf = (server: HttpServer.HttpServer['Service']) =>
  server.address._tag === 'UnixPathAddress' ? 0 : server.address.port;

it.effect('listens on a free loopback port when the preferred one is taken', () =>
  Effect.gen(function* () {
    const taken = portOf(Context.get(yield* Layer.build(listener(0)), HttpServer.HttpServer));
    const fallback = Context.get(yield* Layer.build(listener(taken)), HttpServer.HttpServer);
    expect(fallback.address).toMatchObject({ _tag: 'InetAddressV4' });
    expect(portOf(fallback)).not.toBe(taken);
    expect(portOf(fallback)).toBeGreaterThan(0);
  }).pipe(Effect.scoped),
);
