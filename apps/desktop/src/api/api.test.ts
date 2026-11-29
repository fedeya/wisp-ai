import { test, expect, vi, beforeEach } from 'vitest';
import { it } from '@effect/vitest';
import { invoke } from '@tauri-apps/api/core';
import { Effect, Schema } from 'effect';
import { connectionSetup } from '@wisp/protocol/providers';
import { desktop } from './index';
import { serverRequest } from './server-request';
import { layer as serverLayer } from './server';
import { entered, failureMessage, nativeCall, rejectionText, serverCall } from './calls';
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

it.effect('invalid desktop commands are rejected before crossing IPC', () =>
  Effect.gen(function* () {
    const invalid = yield* Effect.flip(
      serverCall((client) => client.mcps.setCapability({ payload: { id: '', enabled: true } })),
    );
    expect(invalid).toBeInstanceOf(Schema.SchemaError);
    const unnamed = yield* Effect.flip(
      serverCall((client) =>
        Effect.flatMap(
          entered(connectionSetup, { provider: 'openai', name: '  ', models: [] }),
          (payload) => client.connections.save({ payload }),
        ),
      ),
    );
    expect(unnamed).toBeInstanceOf(Schema.SchemaError);
    expect(invoke).not.toHaveBeenCalled();
  }).pipe(Effect.provide(serverLayer)),
);
test('the Rust host’s own routes are not the webview’s to call', async () => {
  await expect(serverRequest('/addon/transport', { action: 'pause' })).rejects.toThrow(
    'Unsupported desktop operation.',
  );
  expect(invoke).not.toHaveBeenCalled();
});
it.effect('malformed replies do not become trusted UI state', () =>
  Effect.gen(function* () {
    vi.mocked(invoke).mockResolvedValue({ ready: true });
    const status = yield* Effect.flip(serverCall((client) => client.status.read()));
    expect(status).toBeInstanceOf(Schema.SchemaError);
    vi.mocked(invoke).mockResolvedValue({ ok: 'yes' });
    const opened = yield* Effect.flip(
      serverCall((client) => client.routines.open({ payload: { id: 'run-one' } })),
    );
    expect(opened).toBeInstanceOf(Schema.SchemaError);
  }).pipe(Effect.provide(serverLayer)),
);
test('malformed native info does not become trusted UI state', async () => {
  vi.mocked(invoke).mockResolvedValue({ ok: 'yes' });
  await expect(desktop('desktop_info')).rejects.toThrow();
});
it.effect('the typed client forwards through the Rust server command', () =>
  Effect.gen(function* () {
    vi.mocked(invoke).mockResolvedValue({ ok: true, model: 'sol' });
    expect(
      yield* serverCall((client) => client.models.setDefault({ payload: { model: 'sol' } })),
    ).toEqual({ ok: true, model: 'sol' });
    expect(invoke).toHaveBeenCalledWith('server_request', {
      method: 'POST',
      route: '/auth/model',
      body: { model: 'sol' },
    });
    vi.mocked(invoke).mockResolvedValue({ revision: 2, status: 'signed_out', profiles: [] });
    yield* serverCall((client) => client.auth.cancel());
    expect(invoke).toHaveBeenLastCalledWith('server_request', {
      method: 'POST',
      route: '/auth/cancel',
      body: null,
    });
    vi.mocked(invoke).mockResolvedValue({ models: [] });
    yield* serverCall((client) => client.models.list());
    expect(invoke).toHaveBeenLastCalledWith('server_request', {
      method: 'GET',
      route: '/auth/models',
      body: null,
    });
  }).pipe(Effect.provide(serverLayer)),
);
it.effect('what the player entered is sent as the server decodes it', () =>
  Effect.gen(function* () {
    vi.mocked(invoke).mockResolvedValue({ id: 'saved' });
    const model = { id: 'gpt-5' };
    const saved = yield* serverCall((client) =>
      Effect.flatMap(
        entered(connectionSetup, {
          provider: 'openai',
          name: ' Mine ',
          apiKey: ' sk-test ',
          models: [model],
        }),
        (payload) => client.connections.save({ payload }),
      ),
    );
    expect(saved).toEqual({ id: 'saved' });
    expect(invoke).toHaveBeenCalledWith('server_request', {
      method: 'POST',
      route: '/connections/save',
      body: { provider: 'openai', name: 'Mine', apiKey: 'sk-test', models: [model] },
    });
  }).pipe(Effect.provide(serverLayer)),
);
it.effect('server failures fail with the server message', () =>
  Effect.gen(function* () {
    vi.mocked(invoke).mockRejectedValue('Choose an available model.');
    const refused = yield* Effect.flip(
      serverCall((client) => client.models.setDefault({ payload: { model: 'nope' } })),
    );
    expect(refused._tag).toBe('HostCallFailed');
    expect(rejectionText(refused)).toBe('Choose an available model.');
  }).pipe(Effect.provide(serverLayer)),
);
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
