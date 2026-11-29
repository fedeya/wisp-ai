import type { ModelSend } from '../src/models/connection-model.ts';

/** Sends each model request to `origin` with `fetch`, so a test can read it there. */
export const fetchSend =
  (origin: string): ModelSend =>
  (request, signal) =>
    fetch(origin + request.path, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      signal,
    });
