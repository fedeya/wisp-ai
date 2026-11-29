import type { Types } from 'effect';
import type { NativeCommand, NativeReply } from '@wisp/protocol/native-commands';
import type { DesktopInfo, Status } from './api';
import type { desktop } from './api/desktop';

type Desktop = typeof desktop;
type Args = Parameters<Desktop>[1];

/** The host's report on a configured install, with the changes a test needs. */
export function desktopInfoFixture(changes: Partial<DesktopInfo> = {}): DesktopInfo {
  return {
    configured: true,
    wow: String.raw`E:\WoW`,
    version: '0.0.1',
    platform: 'windows',
    dataDirectory: 'userdata',
    ...changes,
  };
}

/** A reply for every native command, each shaped by its contract. */
type NativeReplies = { [C in NativeCommand]: NativeReply<C> };

/** What each native command answers when a test does not say otherwise: nothing to report. */
const idle: NativeReplies = {
  server_request: undefined,
  desktop_info: desktopInfoFixture(),
  auto_update_addon: null,
  detect_game_folders: [],
  start_server: null,
  pick_folder: null,
  install_addon: '',
  open_sign_in: null,
  open_exa_dashboard: null,
  open_logs: null,
  read_logs: '',
  import_legacy: '',
  telemetry_settings: { enabled: false, active: false },
  telemetry_screen: null,
  telemetry_onboarding: null,
  update_channel: 'stable',
  check_update: { supported: false, update: null },
  download_update: '',
  install_update: null,
  update_auto_install: false,
  game_running: false,
  notify: null,
  autostart_enabled: false,
  set_autostart: false,
  updater_ready: null,
  updater_status: { phase: 'preparing', percent: null, log: [], error: null },
  updater_close: null,
};

/** A connected, idle server's status, as the tests start from; each call returns a new object to change. */
export function statusFixture(): Types.DeepMutable<Status> {
  return {
    ready: true,
    gameConnected: true,
    activeTurns: 0,
    connections: [],
    model: 'luna',
    auth: {
      status: 'connected',
      revision: 1,
      activeId: 'first',
      account: 'Player',
      profiles: [{ id: 'first', label: 'First account', connected: true }],
    },
    mcps: [],
    integrations: [],
    panels: [],
    routines: [],
    routineRuns: [],
    characters: {},
    appUpdate: null,
    features: { channel: 'stable', flags: [] },
  };
}

/** For a native command, how the host answers a call, from the call's arguments. */
export type DesktopReplies = {
  [C in NativeCommand]?: (args: Args) => NativeReply<C> | Promise<NativeReply<C>>;
};

/**
 * A fake of the native host for a test: the given replies, then `fallback`
 * for every other command, which answers as an idle host does. Replies are
 * typed by the command's contract, so a fixture that the real host could
 * not send does not compile.
 */
export function fakeDesktop(replies: DesktopReplies, fallback: Desktop = idleDesktop): Desktop {
  return async (command, args) => {
    const reply = replies[command];
    return reply === undefined ? fallback(command, args) : reply(args);
  };
}

/** The fake with no replies of its own. */
export const idleDesktop: Desktop = async (command) => idle[command];
