// @effect-migrated
import { HttpApi } from 'effect/http-api';
import { DesktopWebviewApi } from '@wisp/protocol/desktop-api';
import { desktop } from './desktop';

/** Each route the webview may call, with its method, from the Desktop API. */
const methods = new Map<string, string>();
HttpApi.reflect(DesktopWebviewApi, {
  onGroup: () => {},
  onEndpoint: ({ endpoint }) => {
    methods.set(endpoint.path, endpoint.method);
  },
});

/**
 * The untyped transport under the typed `Server` client. The webview never
 * speaks HTTP: Rust holds the server token and forwards the call, so failures
 * reject with the server's message. `body` is the request's JSON body, if it
 * has one; only the webview's routes of the Desktop API cross IPC.
 */
export function serverRequest(route: string, body?: unknown): Promise<unknown> {
  const method = methods.get(route);
  if (method === undefined) {
    return Promise.reject(Error('Unsupported desktop operation.'));
  }
  return desktop('server_request', { method, route, body: body ?? null });
}
