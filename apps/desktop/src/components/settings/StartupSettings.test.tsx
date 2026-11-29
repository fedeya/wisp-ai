import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { desktop } from '../../api';
import { fakeDesktop } from '../../desktop-test-helpers';
import StartupSettings from './StartupSettings';

vi.mock('../../api', () => ({ native: true, desktop: vi.fn() }));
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
  await screen.findByRole('alert');
  expect(toggle.getAttribute('aria-checked')).toBe('true');
});
