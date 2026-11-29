import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { serverRequest } from './api/server-request';
import { Effect } from 'effect';
import { DesktopSession, desktopStore, mountDesktop } from './desktop-controller';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('./api/server-request', () => ({ serverRequest: vi.fn() }));

const status = {
  ready: true,
  gameConnected: true,
  activeTurns: 0,
  connections: [],
  model: 'luna',
  auth: { status: 'connected', revision: 1, activeId: 'first', profiles: [] },
  mcps: [],
  integrations: [],
  panels: [],
  routines: [],
  routineRuns: [],
  characters: {},
  appUpdate: null,
  features: { channel: 'stable', flags: [] },
};
const info = {
  configured: true,
  wow: 'E:\\WoW',
  dataDirectory: 'userdata',
  platform: 'windows',
  version: '0.0.1',
};
const statusReads = () =>
  vi.mocked(serverRequest).mock.calls.filter(([route]) => route === '/status').length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === 'desktop_info' ? info : null,
  );
  vi.mocked(listen).mockResolvedValue(vi.fn());
  vi.mocked(serverRequest).mockImplementation(async (route) =>
    route === '/status' ? status : { models: [] },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

test('a mounted desktop reads the status every 3 seconds until it unmounts', async () => {
  const unmount = mountDesktop();
  await vi.advanceTimersByTimeAsync(0);
  expect(desktopStore.getState().status).toEqual(status);
  expect(statusReads()).toBe(1);

  await vi.advanceTimersByTimeAsync(2999);
  expect(statusReads()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(statusReads()).toBe(2);
  await vi.advanceTimersByTimeAsync(6000);
  expect(statusReads()).toBe(4);

  unmount();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(statusReads()).toBe(4);
});

test('a poll tick joins a status read in flight instead of starting another', async () => {
  let finish: (value: unknown) => void = () => {};
  const unmount = mountDesktop();
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(serverRequest).mockImplementation(
    (route) =>
      new Promise((resolve) => {
        if (route === '/status') finish = resolve;
        else resolve({ models: [] });
      }),
  );
  await vi.advanceTimersByTimeAsync(3000);
  expect(statusReads()).toBe(2);
  // The read takes longer than the poll interval: the next ticks start nothing.
  await vi.advanceTimersByTimeAsync(4000);
  expect(statusReads()).toBe(2);
  finish(status);
  // The tick after the read completes starts a new one, on the same cadence.
  await vi.advanceTimersByTimeAsync(2000);
  expect(statusReads()).toBe(3);
  unmount();
});

test('host errors show until the desktop unmounts, which removes the listener', async () => {
  const stop = vi.fn<() => void>();
  vi.mocked(listen).mockImplementation(async (_event, handler) => {
    handler({ event: 'desktop-error', id: 1, payload: 'The Wisp server stopped.' });
    return stop;
  });
  const unmount = mountDesktop();
  await vi.advanceTimersByTimeAsync(0);
  expect(desktopStore.getState()).toMatchObject({
    failed: true,
    feedback: 'The Wisp server stopped.',
  });
  unmount();
  expect(stop).toHaveBeenCalledOnce();
});

/** A write that succeeds at once and shows `message`. */
const say = (message: string) =>
  desktopStore.getState().actions.run(
    Effect.gen(function* () {
      const session = yield* DesktopSession;
      yield* session.work('Saying', Effect.void, message);
    }),
  );

test('feedback clears after 5 seconds, and a new message starts the wait over', async () => {
  const unmount = mountDesktop();
  await vi.advanceTimersByTimeAsync(0);

  await say('First.');
  expect(desktopStore.getState().feedback).toBe('First.');
  await vi.advanceTimersByTimeAsync(4000);
  await say('Second.');
  await vi.advanceTimersByTimeAsync(4999);
  expect(desktopStore.getState().feedback).toBe('Second.');
  await vi.advanceTimersByTimeAsync(1);
  expect(desktopStore.getState().feedback).toBe('');
  unmount();
});

test('failure feedback stays for 10 seconds, and none expires while a write is busy', async () => {
  const unmount = mountDesktop();
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(serverRequest).mockRejectedValueOnce('Sign-in is not pending.');
  await desktopStore.getState().actions.run(
    Effect.gen(function* () {
      const session = yield* DesktopSession;
      yield* session.write('Cancelling sign-in', (client) => client.auth.cancel());
    }),
  );
  expect(desktopStore.getState()).toMatchObject({
    failed: true,
    feedback: 'Sign-in is not pending.',
  });
  desktopStore.getState().actions.setBusy('Installing addon');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(desktopStore.getState().feedback).toBe('Sign-in is not pending.');
  desktopStore.getState().actions.setBusy('');
  await vi.advanceTimersByTimeAsync(9999);
  expect(desktopStore.getState().feedback).toBe('Sign-in is not pending.');
  await vi.advanceTimersByTimeAsync(1);
  expect(desktopStore.getState().feedback).toBe('');
  unmount();
});
