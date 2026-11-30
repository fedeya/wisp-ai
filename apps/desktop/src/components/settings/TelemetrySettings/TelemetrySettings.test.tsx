import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { desktop } from '../../../api/desktop';
import { fakeDesktop } from '../../../desktop-test-helpers';
import TelemetrySettings from './TelemetrySettings';

vi.mock('../../../api/desktop', () => ({ native: true, desktop: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

test('usage analytics can be disabled before the server is configured', async () => {
  vi.mocked(desktop).mockImplementation(
    fakeDesktop({
      telemetry_settings: (args) => {
        const enabled = args?.enabled ?? true;
        return { enabled: enabled === true, active: true };
      },
    }),
  );
  render(<TelemetrySettings />);
  const toggle = await screen.findByRole<HTMLButtonElement>('switch', {
    name: 'Share usage analytics',
  });
  await vi.waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  await fireEvent.click(toggle);
  await vi.waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(desktop).toHaveBeenCalledWith('telemetry_settings', { enabled: false });
});

test('failed preference writes keep the saved value and report the error', async () => {
  vi.mocked(desktop).mockResolvedValueOnce({ enabled: false });
  vi.mocked(desktop).mockRejectedValueOnce(Error('read-only'));
  render(<TelemetrySettings />);
  const toggle = await screen.findByRole<HTMLButtonElement>('switch', {
    name: 'Share usage analytics',
  });
  await vi.waitFor(() => expect(toggle.disabled).toBe(false));
  await fireEvent.click(toggle);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('Could not save usage analytics settings. Try again.');
  expect(toggle.getAttribute('aria-checked')).toBe('false');
});
