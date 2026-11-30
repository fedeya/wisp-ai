import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { desktop } from '../../api/desktop';
import { fakeDesktop } from '../../desktop-test-helpers';
import StartupSettings from './StartupSettings';

vi.mock('../../api/desktop', () => ({ native: true, desktop: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

async function findToggle() {
  const toggle = await screen.findByRole<HTMLButtonElement>('switch', {
    name: 'Start Wisp with Windows',
  });
  await vi.waitFor(() => expect(toggle.disabled).toBe(false));
  return toggle;
}

test('starting with Windows can be turned on and reflects the saved value', async () => {
  vi.mocked(desktop).mockImplementation(
    fakeDesktop({ set_autostart: (args) => args?.enabled === true }),
  );
  render(<StartupSettings />);
  const toggle = await findToggle();
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await fireEvent.click(toggle);
  await vi.waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  expect(desktop).toHaveBeenCalledWith('set_autostart', { enabled: true });
});

test('a failed change keeps the current value and reports the error', async () => {
  vi.mocked(desktop).mockResolvedValueOnce(true);
  vi.mocked(desktop).mockRejectedValueOnce(Error('registry denied'));
  render(<StartupSettings />);
  const toggle = await findToggle();
  await fireEvent.click(toggle);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('Could not change the startup setting. Try again.');
  expect(toggle.getAttribute('aria-checked')).toBe('true');
});

test('the setting is read again each time the page opens', async () => {
  vi.mocked(desktop).mockRejectedValueOnce(Error('registry denied'));
  const first = render(<StartupSettings />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('Could not read the startup setting.');
  first.unmount();

  vi.mocked(desktop).mockResolvedValueOnce(true);
  render(<StartupSettings />);
  expect(screen.queryByRole('alert')).toBeNull();
  const toggle = await findToggle();
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  expect(vi.mocked(desktop).mock.calls).toEqual([['autostart_enabled'], ['autostart_enabled']]);
});
