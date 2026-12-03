import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { HttpApi } from 'effect/http-api';
import type { HttpApiGroup } from 'effect/http-api';
import { DesktopApi, DesktopWebviewApi } from '@wisp/protocol/desktop-api';
import { defined } from './support.ts';

const routes = <Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<'desktop', Groups>,
) => {
  const found: { method: string; path: string }[] = [];
  HttpApi.reflect(api, {
    onGroup: () => {},
    onEndpoint: ({ endpoint }) => {
      found.push({ method: endpoint.method, path: endpoint.path });
    },
  });
  return found;
};

const nativeRoutes = () => {
  const source = readFileSync('apps/desktop/src-tauri/src/main.rs', 'utf8');
  const body = defined(
    source.match(/fn permitted\(method: &str, route: &str\) -> bool \{([\s\S]*?)\n\}/)?.[1],
    'main.rs defines permitted(method, route)',
  );
  const allowed = (method: string) => {
    const list = body.match(new RegExp(`method == "${method}"\\s*&&\\s*\\[([^\\]]*)\\]`))?.[1];
    return new Set([...(list ?? '').matchAll(/"([^"]+)"/g)].map((match) => match[1]));
  };
  return { GET: allowed('GET'), POST: allowed('POST') };
};

const isNative = (
  native: ReturnType<typeof nativeRoutes>,
  { method, path }: { method: string; path: string },
) => (method === 'GET' || method === 'POST') && native[method].has(path);

// The native host forwards webview server calls only for routes in `permitted()`;
// a webview route missing there fails in the installed app but not in UI tests.
test('the native host forwards every webview route of the Desktop API with its method', () => {
  const native = nativeRoutes();
  const missing = routes(DesktopWebviewApi)
    .filter((route) => !isNative(native, route))
    .map(({ method, path }) => `${method} ${path}`);
  expect(missing).toEqual([]);
});

// The Rust host calls the addon transport and stop routes itself; the webview must not.
test('the native host forwards none of the routes only it calls', () => {
  const native = nativeRoutes();
  const webview = new Set(routes(DesktopWebviewApi).map(({ method, path }) => `${method} ${path}`));
  const hostOnly = routes(DesktopApi).filter(
    ({ method, path }) => !webview.has(`${method} ${path}`),
  );
  expect(hostOnly.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
    'POST /addon/transport',
    'POST /stop',
  ]);
  expect(hostOnly.filter((route) => isNative(native, route))).toEqual([]);
});
