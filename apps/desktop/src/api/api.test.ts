import { test, expect, vi, beforeEach } from 'vitest';
import { it } from '@effect/vitest';
import { invoke } from '@tauri-apps/api/core';
import { Effect, Schema } from 'effect';
import { connectionSetup } from '@wisp/protocol/providers';
import { callServer, desktop } from './index';
import { serverRequest } from './server-request';
import { layer as serverLayer } from './server';
import { entered, failureMessage, nativeCall, rejectionText, serverCall } from './calls';
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

test('invalid desktop commands are rejected before crossing IPC', async () => {
  await expect(
    callServer((client) => client.mcps.setCapability({ payload: { id: '', enabled: true } })),
  ).rejects.toBeInstanceOf(Schema.SchemaError);
  await expect(
    callServer((client) =>
      Effect.flatMap(
        entered(connectionSetup, { provider: 'openai', name: '  ', models: [] }),
        (payload) => client.connections.save({ payload }),
      ),
    ),
  ).rejects.toBeInstanceOf(Schema.SchemaError);
  // The Rust host's own routes are not the webview's to call.
  await expect(serverRequest('/addon/transport', { action: 'pause' })).rejects.toThrow(
    'Unsupported desktop operation.',
  );
  expect(invoke).not.toHaveBeenCalled();
});
test('malformed replies and native info do not become trusted UI state', async () => {
  vi.mocked(invoke).mockResolvedValue({ ready: true });
  await expect(callServer((client) => client.status.read())).rejects.toBeInstanceOf(
    Schema.SchemaError,
  );
  vi.mocked(invoke).mockResolvedValue({ ok: 'yes' });
  await expect(
    callServer((client) => client.routines.open({ payload: { id: 'run-one' } })),
  ).rejects.toBeInstanceOf(Schema.SchemaError);
  await expect(desktop('desktop_info')).rejects.toThrow();
});
test('the typed client forwards through the Rust server command', async () => {
  vi.mocked(invoke).mockResolvedValue({ ok: true, model: 'sol' });
  await expect(
    callServer((client) => client.models.setDefault({ payload: { model: 'sol' } })),
  ).resolves.toEqual({ ok: true, model: 'sol' });
  expect(invoke).toHaveBeenCalledWith('server_request', {
    method: 'POST',
    route: '/auth/model',
    body: { model: 'sol' },
  });
  vi.mocked(invoke).mockResolvedValue({ revision: 2, status: 'signed_out', profiles: [] });
  await callServer((client) => client.auth.cancel());
  expect(invoke).toHaveBeenLastCalledWith('server_request', {
    method: 'POST',
    route: '/auth/cancel',
    body: null,
  });
  vi.mocked(invoke).mockResolvedValue({ models: [] });
  await callServer((client) => client.models.list());
  expect(invoke).toHaveBeenLastCalledWith('server_request', {
    method: 'GET',
    route: '/auth/models',
    body: null,
  });
});
test('what the player entered is sent as the server decodes it', async () => {
  vi.mocked(invoke).mockResolvedValue({ id: 'saved' });
  const model = { id: 'gpt-5' };
  await expect(
    callServer((client) =>
      Effect.flatMap(
        entered(connectionSetup, {
          provider: 'openai',
          name: ' Mine ',
          apiKey: ' sk-test ',
          models: [model],
        }),
        (payload) => client.connections.save({ payload }),
      ),
    ),
  ).resolves.toEqual({ id: 'saved' });
  expect(invoke).toHaveBeenCalledWith('server_request', {
    method: 'POST',
    route: '/connections/save',
    body: { provider: 'openai', name: 'Mine', apiKey: 'sk-test', models: [model] },
  });
});
test('server failures reject with the server message', async () => {
  vi.mocked(invoke).mockRejectedValue('Choose an available model.');
  await expect(
    callServer((client) => client.models.setDefault({ payload: { model: 'nope' } })),
  ).rejects.toBe('Choose an available model.');
});
test('every native reply is decoded with its command contract', async () => {
  vi.mocked(invoke).mockResolvedValue('yes');
  await expect(desktop('autostart_enabled')).rejects.toThrow();
  vi.mocked(invoke).mockResolvedValue(true);
  await expect(desktop('set_autostart', { enabled: true })).resolves.toBe(true);
  expect(invoke).toHaveBeenLastCalledWith('set_autostart', { enabled: true });

  vi.mocked(invoke).mockResolvedValue('beta');
  await expect(desktop('update_channel')).rejects.toThrow();
  vi.mocked(invoke).mockResolvedValue('nightly');
  await expect(desktop('update_channel')).resolves.toBe('nightly');

  const update = { version: '0.4.0', notes: null, downgrade: false };
  vi.mocked(invoke).mockResolvedValue({ supported: true, update });
  await expect(desktop('check_update')).resolves.toEqual({ supported: true, update });
  vi.mocked(invoke).mockResolvedValue({ supported: true, update: { version: '0.4.0' } });
  await expect(desktop('check_update')).rejects.toThrow();

  vi.mocked(invoke).mockResolvedValue(['C:\\WoW', 7]);
  await expect(desktop('detect_game_folders')).rejects.toThrow();
  vi.mocked(invoke).mockResolvedValue({ enabled: true });
  await expect(desktop('telemetry_settings')).rejects.toThrow();
  vi.mocked(invoke).mockResolvedValue({ wow: 'C:\\WoW', addonOutdated: 'no' });
  await expect(desktop('auto_update_addon')).rejects.toThrow();
  vi.mocked(invoke).mockResolvedValue(null);
  await expect(desktop('auto_update_addon')).resolves.toBeNull();
  await expect(desktop('pick_folder')).resolves.toBeNull();
});
test('a command that returns nothing answers null', async () => {
  vi.mocked(invoke).mockResolvedValue(null);
  await expect(desktop('start_server')).resolves.toBeNull();
  vi.mocked(invoke).mockResolvedValue({ started: true });
  await expect(desktop('start_server')).rejects.toThrow();
});
test('valid native info preserves an unconfigured installation', async () => {
  const info = {
    configured: false,
    wow: null,
    dataDirectory: 'test',
    platform: 'windows',
    version: '0.0.1',
    addonOutdated: null,
  };
  vi.mocked(invoke).mockResolvedValue(info);
  expect(await desktop('desktop_info')).toEqual(info);
});
it.effect('failed calls fail with typed errors that keep the text the player reads', () =>
  Effect.gen(function* () {
    vi.mocked(invoke).mockRejectedValue('Choose an available model.');
    const refused = yield* Effect.flip(
      serverCall((client) => client.models.setDefault({ payload: { model: 'nope' } })),
    );
    expect(refused._tag).toBe('HostCallFailed');
    expect(failureMessage(refused)).toBe('Choose an available model.');
    const recovered = yield* serverCall((client) => client.auth.cancel()).pipe(
      Effect.as(''),
      Effect.catchTag('HostCallFailed', ({ message }) => Effect.succeed(message)),
    );
    expect(recovered).toBe('Choose an available model.');

    vi.mocked(invoke).mockRejectedValue(Error('The host is gone.'));
    const gone = yield* Effect.flip(nativeCall('start_server'));
    expect(gone._tag).toBe('HostCallFailed');
    expect(rejectionText(gone)).toBe('Error: The host is gone.');
    expect(failureMessage(gone)).toBe('The host is gone.');

    vi.mocked(invoke).mockResolvedValue('yes');
    const malformed = yield* Effect.flip(nativeCall('autostart_enabled'));
    expect(malformed._tag).toBe('SchemaError');
    expect(rejectionText(malformed)).toBe(String(malformed));

    const invalid = yield* Effect.flip(
      serverCall((client) => client.mcps.setCapability({ payload: { id: '', enabled: true } })),
    );
    expect(invalid._tag).toBe('SchemaError');
  }).pipe(Effect.provide(serverLayer)),
);
