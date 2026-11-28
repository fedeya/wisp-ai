// @effect-migrated
import { describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HttpApi } from 'effect/http-api';
import type { HttpApiGroup } from 'effect/http-api';
import {
  DesktopApi,
  DesktopAuthorization,
  DesktopRequestError,
  DesktopRequestErrors,
  DesktopWebviewApi,
  desktopRequestRefused,
} from '../src/desktop-api.ts';

interface Route {
  readonly route: string;
  readonly middleware: readonly string[];
  readonly errorStatuses: readonly number[];
}

const routes = <Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<'desktop', Groups>,
) => {
  const found: Route[] = [];
  HttpApi.reflect(api, {
    onGroup: () => {},
    onEndpoint: ({ endpoint, middleware, errors }) => {
      found.push({
        route: `${endpoint.method} ${endpoint.path}`,
        middleware: [...middleware].map(({ key }) => key),
        errorStatuses: [...errors.keys()],
      });
    },
  });
  return found;
};

describe('Desktop API', () => {
  it('serves the webview the routes it always had, and the Rust host two more', () => {
    const webview = routes(DesktopWebviewApi).map(({ route }) => route);
    expect(webview.sort()).toEqual(
      [
        'GET /status',
        'GET /auth/models',
        'POST /auth/start',
        'POST /auth/cancel',
        'POST /auth/disconnect',
        'POST /auth/select',
        'POST /auth/model',
        'POST /connections/save',
        'POST /connections/test',
        'POST /connections/discover',
        'POST /connections/remove',
        'POST /search/save',
        'POST /search/test',
        'POST /search/remove-exa',
        'POST /integrations/set',
        'POST /mcps/test',
        'POST /mcps/save',
        'POST /mcps/remove',
        'POST /panels/action',
        'POST /routines/action',
        'POST /routines/open',
        'POST /simulator/character',
        'POST /app-update',
        'POST /features/set',
      ].sort(),
    );
    expect(
      routes(DesktopApi)
        .map(({ route }) => route)
        .filter((route) => !webview.includes(route))
        .sort(),
    ).toEqual(['POST /addon/transport', 'POST /stop']);
  });

  it('guards every route and refuses with status 400', () => {
    for (const route of routes(DesktopApi)) {
      expect(route.middleware.includes(DesktopAuthorization.key), route.route).toBe(true);
      expect(route.middleware.includes(DesktopRequestErrors.key), route.route).toBe(true);
      expect(route.errorStatuses, route.route).toEqual([400]);
    }
  });

  it.effect('sends a refusal as { error }', () =>
    Effect.gen(function* () {
      const refusal = new DesktopRequestError({ message: 'Choose an available model.' });
      expect(yield* Schema.encodeEffect(desktopRequestRefused)(refusal)).toEqual({
        error: 'Choose an available model.',
      });
      expect(
        yield* Schema.decodeUnknownEffect(desktopRequestRefused)({ error: 'Panel not found' }),
      ).toStrictEqual(new DesktopRequestError({ message: 'Panel not found' }));
      expect(
        yield* Effect.flip(Schema.decodeUnknownEffect(desktopRequestRefused)({ message: 'x' })),
      ).toBeInstanceOf(Schema.SchemaError);
    }),
  );
});
