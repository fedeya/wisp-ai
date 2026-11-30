import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Effect, Option } from 'effect';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { serverRequest } from './api/server-request';
import { DesktopSession, desktopStore, mountDesktop } from './desktop-controller';
import { desktopInfoFixture, statusFixture } from './desktop-test-helpers';
import { useDesktopRun } from './use-desktop';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn<typeof invoke>() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn<typeof listen>() }));
vi.mock('./api/server-request', () => ({ serverRequest: vi.fn<typeof serverRequest>() }));

const signedOut = { revision: 2, status: 'signed_out', profiles: [] };
const statusReads = () =>
  vi.mocked(serverRequest).mock.calls.filter(([route]) => route === '/status').length;

/** A pending `/auth/cancel` request; the test answers it with the returned function. */
function pendingCancel() {
  let answer: ((reply: unknown) => void) | undefined;
  vi.mocked(serverRequest).mockImplementation((route) =>
    route === '/auth/cancel'
      ? new Promise((resolve) => {
          answer = resolve;
        })
      : Promise.resolve(route === '/status' ? statusFixture() : { models: [] }),
  );
  return (reply: unknown) => answer?.(reply);
}

const cancelSignIn = Effect.gen(function* () {
  const session = yield* DesktopSession;
  yield* session.work(
    'Cancelling sign-in',
    session.call((client) => client.auth.cancel()),
    'Sign-in cancelled.',
  );
});

function CancelButton() {
  const run = useDesktopRun();
  return (
    <button type="button" onClick={() => void run(cancelSignIn)}>
      Cancel sign-in
    </button>
  );
}

// The session's runtime exists before the desktop mounts. Only the
// interruption test mounts it, to dispose it; the others run no status poll.
beforeEach(() => {
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === 'desktop_info' ? desktopInfoFixture() : null,
  );
  vi.mocked(listen).mockResolvedValue(vi.fn());
  vi.mocked(serverRequest).mockImplementation(async (route) =>
    route === '/status' ? statusFixture() : { models: [] },
  );
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('a write a component started finishes and refreshes after the component unmounts', async () => {
  const answer = pendingCancel();
  const view = render(<CancelButton />);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel sign-in' }));
  expect(desktopStore.getState().busy).toBe('Cancelling sign-in');
  view.unmount();

  expect(statusReads()).toBe(0);
  answer(signedOut);
  await waitFor(() =>
    expect(desktopStore.getState()).toMatchObject({ busy: '', feedback: 'Sign-in cancelled.' }),
  );
  await waitFor(() => expect(statusReads()).toBe(1));
});

test('unmounting the desktop interrupts a write in flight', async () => {
  const unmount = mountDesktop();
  await waitFor(() => expect(desktopStore.getState().status).not.toBeNull());
  const answer = pendingCancel();
  const done = desktopStore.getState().actions.run(cancelSignIn);
  const reads = statusReads();
  unmount();
  await expect(done).resolves.toBeUndefined();
  answer(signedOut);
  // The answer would refresh the status at once if the write still ran.
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  expect(statusReads()).toBe(reads);
});

test('work succeeds with the result, or none when the write failed or another was busy', async () => {
  const results: Option.Option<string>[] = [];
  const record = (action: Effect.Effect<Option.Option<string>, never, DesktopSession>) =>
    desktopStore.getState().actions.run(
      Effect.gen(function* () {
        results.push(yield* action);
      }),
    );
  const read = Effect.gen(function* () {
    const session = yield* DesktopSession;
    return yield* session.work('Reading', Effect.succeed('read'));
  });

  await record(read);
  vi.mocked(serverRequest).mockRejectedValueOnce('Sign-in is not pending.');
  await record(
    Effect.gen(function* () {
      const session = yield* DesktopSession;
      const cancelled = yield* session.work(
        'Cancelling sign-in',
        session.call((client) => client.auth.cancel()),
      );
      return Option.map(cancelled, () => 'cancelled');
    }),
  );
  expect(desktopStore.getState()).toMatchObject({
    failed: true,
    feedback: 'Sign-in is not pending.',
  });
  desktopStore.getState().actions.setBusy('Installing addon');
  await record(read);
  expect(results).toEqual([Option.some('read'), Option.none(), Option.none()]);
  desktopStore.getState().actions.setBusy('');
});
