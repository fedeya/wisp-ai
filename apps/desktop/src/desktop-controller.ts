// @effect-migrated allow=effectRuns: the store's one ManagedRuntime, made and disposed with each desktop session
import { Channel } from '@tauri-apps/api/core';
import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  FiberSet,
  Layer,
  ManagedRuntime,
  Option,
  Queue,
  Ref,
  Result,
  Semaphore,
  Stream,
} from 'effect';
import { constVoid } from 'effect/Function';
import { createStore } from 'zustand/vanilla';
import { native, type DesktopInfo, type Mcp, type Model, type Panel, type Status } from './api';
import { mcpSetup } from '@wisp/protocol/mcp-setup';
import { layer as serverLayer, Server } from './api/server';
import type { ServerClient } from './api/server';
import type { ServerFailure } from './api/calls';
import {
  serverCallWith,
  entered,
  failureMessage,
  nativeCall,
  promised,
  rejection,
  type DesktopCallError,
} from './api/calls';
import * as ServerLifecycle from './server-lifecycle';

/** A destructive action the player confirms first; the dialog runs `action` with `run`. */
type Confirmation = { label: string; action: Effect.Effect<unknown, never, DesktopSession> };
type DesktopState = {
  status: Status | null;
  info: DesktopInfo | null;
  loading: boolean;
  starting: boolean;
  busy: string;
  busyTarget: string;
  feedback: string;
  failed: boolean;
  wow: string;
  detectedFolders: string[];
  detectingGame: boolean;
  detectionFailed: boolean;
  models: Model[];
  logs: string;
  confirm: Confirmation | null;
  connectionError: string;
  modelsError: string;
  onboarding: boolean;
  /** The automatic addon update after an app update is running. */
  addonUpdating: boolean;
  /** "Start with Windows", as the host reports it. */
  startup: NativeSetting;
  /** Usage analytics, as the host reports it. */
  telemetry: NativeSetting;
};

/** A switch the native host keeps, such as starting with Windows. */
export type NativeSetting = {
  /** What the host reported; null until it has. */
  readonly enabled: boolean | null;
  /** The value being saved, while the host saves it. */
  readonly pending: boolean | null;
  /** Why reading or saving it failed, for the player. */
  readonly error: string;
};
type NativeSettingName = 'startup' | 'telemetry';

const unreadSetting: NativeSetting = { enabled: null, pending: null, error: '' };

const onboardingKey = 'wisp:onboarding:v1';

/** Whether setup still has to finish; webview storage can be unavailable. */
const resumeOnboarding = (configured: boolean) =>
  Effect.try(() => {
    const saved = localStorage.getItem(onboardingKey);
    const pending = saved === 'pending' || (!configured && saved !== 'complete');
    if (pending) localStorage.setItem(onboardingKey, 'pending');
    return pending;
  }).pipe(Effect.orElseSucceed(() => !configured));

/** Remembers setup as done; it can still finish when webview storage is unavailable. */
const completeOnboarding = () => Result.try(() => localStorage.setItem(onboardingKey, 'complete'));

const initialState: DesktopState = {
  status: null,
  info: null,
  loading: true,
  starting: false,
  busy: '',
  busyTarget: '',
  feedback: '',
  failed: false,
  wow: '',
  detectedFolders: [],
  detectingGame: false,
  detectionFailed: false,
  models: [],
  logs: '',
  confirm: null,
  connectionError: '',
  modelsError: '',
  onboarding: false,
  addonUpdating: false,
  startup: unreadSetting,
  telemetry: unreadSetting,
};

export const desktopConnected = ({ status }: DesktopState) =>
  status?.modelConnected ?? status?.auth.status === 'connected';
export const desktopActive = ({ status }: DesktopState) => (status?.activeTurns ?? 0) > 0;
export const desktopLocked = (state: DesktopState) => !!state.busy || desktopActive(state);

export function desktopReadiness(
  state: DesktopState,
):
  | 'loading'
  | 'updating'
  | 'update'
  | 'starting'
  | 'unavailable'
  | 'setup'
  | 'account'
  | 'agent'
  | 'waiting'
  | 'ready' {
  const { loading, info, status, starting, addonUpdating } = state;
  if (loading) return 'loading';
  if (addonUpdating && info?.addonOutdated) return 'updating';
  if (info?.addonOutdated || info?.addonUpdateNotice === 'failed') return 'update';
  if (!status) return starting ? 'starting' : 'unavailable';
  if (!info?.configured) return 'setup';
  if (!desktopConnected(state)) return 'account';
  if (!status.ready) return 'agent';
  return status.gameConnected ? 'ready' : 'waiting';
}

/** The store's state when a session Effect reads it. */
const current = Effect.sync(() => desktopStore.getState());

/** Every state of the store, starting with the current one. */
const states = Stream.callback<DesktopState>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      Queue.offerUnsafe(queue, desktopStore.getState());
      return desktopStore.subscribe((state) => {
        Queue.offerUnsafe(queue, state);
      });
    }),
    (unsubscribe) => Effect.sync(unsubscribe),
  ),
);

/** The feedback on screen while nothing is busy, or null. */
type ShownFeedback = { readonly feedback: string; readonly failed: boolean } | null;
const shownFeedback = ({ feedback, failed, busy }: DesktopState): ShownFeedback =>
  feedback && !busy ? { feedback, failed } : null;
const sameFeedback = (a: ShownFeedback, b: ShownFeedback) =>
  a === b || (a !== null && b !== null && a.feedback === b.feedback && a.failed === b.failed);

/** How long a status read may fail quietly while the server starts. */
const startupGraceMillis = 15_000;

/**
 * The desktop session's server and native calls. Its fibers live in the layer's
 * scope, so disposing the runtime that built it stops them all.
 */
const makeSession = (update: (patch: Partial<DesktopState>) => void) => {
  const set = (patch: Partial<DesktopState>) => Effect.sync(() => update(patch));
  return Effect.gen(function* () {
    const serverCall = serverCallWith(yield* Server);
    const loadedAccount = yield* Ref.make('');
    const startupDeadline = yield* Ref.make(0);
    const appUpdate = yield* Ref.make<string | null>(null);
    const statusReads = yield* FiberHandle.make<void, never>();
    const statusReadLock = yield* Semaphore.make(1);
    const appUpdateSyncs = yield* FiberHandle.make<void, never>();
    const background = yield* FiberSet.make<void, never>();
    const detached = yield* FiberSet.make();
    /** Each native setting's read or save in flight; a new read replaces it. */
    const settingCalls = {
      startup: yield* FiberHandle.make<void, never>(),
      telemetry: yield* FiberHandle.make<void, never>(),
    };

    const loadModels = Effect.gen(function* () {
      yield* set({ models: [] });
      const { models } = yield* serverCall((client) => client.models.list());
      yield* set({ models: [...models], modelsError: '' });
    });

    /**
     * Tell the server which app update the game should announce. Status reads
     * call this too, so a restarted server or a failed send catches up.
     */
    const syncAppUpdate = Effect.fn('DesktopSession.syncAppUpdate')(function* (
      reported: string | null | undefined,
    ) {
      const version = yield* Ref.get(appUpdate);
      if (!native || reported === undefined || reported === version) return;
      yield* FiberHandle.run(
        appUpdateSyncs,
        serverCall((client) => client.appUpdate.report({ payload: { version } })).pipe(
          Effect.ignore,
        ),
        { onlyIfMissing: true },
      );
    });

    const readStatus = Effect.gen(function* () {
      const status = yield* serverCall((client) => client.status.read());
      yield* set({ status, connectionError: '', starting: false });
      yield* syncAppUpdate(status.appUpdate);
      const catalogRevision = JSON.stringify([
        status.auth.activeId,
        status.auth.status,
        status.auth.revision,
        status.connections,
      ]);
      const locked = desktopLocked(yield* current);
      if (catalogRevision !== (yield* Ref.get(loadedAccount)) && !locked) {
        yield* Ref.set(loadedAccount, catalogRevision);
        yield* loadModels.pipe(
          Effect.catch((error) =>
            Ref.set(loadedAccount, '').pipe(
              Effect.andThen(set({ modelsError: failureMessage(error) })),
            ),
          ),
        );
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Ref.set(loadedAccount, '');
          const now = yield* Clock.currentTimeMillis;
          const starting = (yield* current).starting && now < (yield* Ref.get(startupDeadline));
          yield* set({
            status: null,
            starting,
            connectionError: starting ? '' : failureMessage(error),
          });
        }),
      ),
      Effect.ensuring(set({ loading: false })),
    );

    /** The status read in flight, or a new one; it runs even if the caller stops waiting. */
    const startStatusRead = statusReadLock.withPermit(
      FiberHandle.get(statusReads).pipe(
        Effect.flatMap(
          Option.match({
            onSome: Effect.succeed,
            onNone: () => FiberHandle.run(statusReads, readStatus),
          }),
        ),
      ),
    );

    const refresh = native ? Effect.flatMap(startStatusRead, Fiber.join) : Effect.void;

    // A read started before the write completed may still contain the old values.
    const refreshAfterWrite = FiberHandle.awaitEmpty(statusReads).pipe(Effect.andThen(refresh));

    /**
     * Runs a write while the store shows it as busy (`label`, on `target`), then
     * refreshes the status. Shows `success` (or the action's own feedback, or
     * "Done.") when it succeeds, nothing when `success` is null, and the failure
     * when it fails. Succeeds with the action's result, or none when another
     * write was busy or the action failed.
     */
    const work = Effect.fn('DesktopSession.work')(function* <A, R>(
      label: string,
      action: Effect.Effect<A, DesktopCallError, R>,
      success?: string | null,
      target?: string,
    ) {
      if ((yield* current).busy) return Option.none<A>();
      yield* set({ busy: label, busyTarget: target ?? '', failed: false, feedback: '' });
      const done = yield* action.pipe(
        Effect.tap(
          success === null
            ? Effect.void
            : Effect.flatMap(current, ({ feedback }) =>
                set({ feedback: success || feedback || 'Done.' }),
              ),
        ),
        Effect.map(Option.some),
        Effect.catch((error) =>
          set({ failed: true, feedback: failureMessage(error) }).pipe(Effect.as(Option.none<A>())),
        ),
        Effect.ensuring(set({ busy: '', busyTarget: '' })),
      );
      yield* refreshAfterWrite;
      return done;
    });

    const expectService = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.set(startupDeadline, now + startupGraceMillis);
      yield* set({ starting: true, connectionError: '' });
    });

    const launchServer = expectService.pipe(
      Effect.andThen(nativeCall('start_server')),
      Effect.tapError(() => set({ starting: false })),
      Effect.asVoid,
    );

    const pickFolder = Effect.gen(function* () {
      if ((yield* current).detectingGame) return;
      const folder = yield* nativeCall('pick_folder');
      if (folder) yield* set({ wow: folder });
    });

    const searchInstallations = Effect.gen(function* () {
      const state = yield* current;
      const { info, detectingGame, wow: previous } = state;
      if (!native || info?.configured || detectingGame || desktopLocked(state)) return;
      yield* set({ detectingGame: true, detectionFailed: false, feedback: '', failed: false });
      const folders = new Set<string>();
      const addFolder = (folder: string) => {
        if (!desktopStore.getState().info?.configured) folders.add(folder);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const onFound = new Channel<string>();
          onFound.onmessage = addFolder;
          return onFound;
        }),
        // Folders reported after the search ends are not offered.
        (onFound) =>
          Effect.sync(() => {
            onFound.onmessage = constVoid;
          }),
      ).pipe(
        Effect.flatMap((onFound) => nativeCall('detect_game_folders', { onFound })),
        Effect.flatMap((found) => Effect.sync(() => found.forEach(addFolder))),
        Effect.catch(() => set({ detectionFailed: true })),
        Effect.scoped,
        Effect.ensuring(
          Effect.suspend(() => {
            const detectedFolders = [...folders];
            return set({
              detectedFolders,
              wow: folders.has(previous) ? previous : detectedFolders[0] || '',
              detectingGame: false,
            });
          }),
        ),
      );
    });

    /** How each native setting is read and saved, and what the player reads when that fails. */
    const nativeSettings = {
      startup: {
        read: nativeCall('autostart_enabled'),
        save: (enabled: boolean) => nativeCall('set_autostart', { enabled }),
        readFailed: 'Could not read the startup setting.',
        saveFailed: 'Could not change the startup setting. Try again.',
      },
      telemetry: {
        read: Effect.map(nativeCall('telemetry_settings'), ({ enabled }) => enabled),
        save: (enabled: boolean) =>
          Effect.map(nativeCall('telemetry_settings', { enabled }), (settings) => settings.enabled),
        readFailed: 'Could not load usage analytics settings.',
        saveFailed: 'Could not save usage analytics settings. Try again.',
      },
    };

    const putSetting = (name: NativeSettingName, setting: NativeSetting) =>
      name === 'startup' ? set({ startup: setting }) : set({ telemetry: setting });
    const patchSetting = (name: NativeSettingName, patch: Partial<NativeSetting>) =>
      Effect.flatMap(current, (state) => putSetting(name, { ...state[name], ...patch }));

    /** Reads a native setting afresh, as a settings page does each time it opens. */
    const readSetting = Effect.fn('DesktopSession.readSetting')(function* (
      name: NativeSettingName,
    ) {
      if (!native) return;
      const { read, readFailed } = nativeSettings[name];
      yield* FiberHandle.clear(settingCalls[name]);
      yield* putSetting(name, unreadSetting);
      yield* FiberHandle.run(
        settingCalls[name],
        read.pipe(
          Effect.flatMap((enabled) => patchSetting(name, { enabled })),
          Effect.catch(() => patchSetting(name, { error: readFailed })),
        ),
      );
    });

    /** Saves a native setting once it was read, unless a save is already pending. */
    const changeSetting = Effect.fn('DesktopSession.changeSetting')(function* (
      name: NativeSettingName,
      value: boolean,
    ) {
      const { enabled, pending } = (yield* current)[name];
      if (enabled === null || pending !== null) return;
      const { save, saveFailed } = nativeSettings[name];
      yield* patchSetting(name, { pending: value, error: '' });
      yield* FiberHandle.run(
        settingCalls[name],
        save(value).pipe(
          Effect.flatMap((saved) => patchSetting(name, { enabled: saved })),
          Effect.catch(() => patchSetting(name, { error: saveFailed })),
          Effect.ensuring(patchSetting(name, { pending: null })),
        ),
      );
    });

    /**
     * Clears the feedback 5 seconds after it shows (10 after a failure), once
     * nothing is busy. Another message, or a write starting, starts the wait over.
     */
    const expireFeedback = Effect.gen(function* () {
      const expiry = yield* FiberHandle.make<void, never>();
      yield* states.pipe(
        Stream.map(shownFeedback),
        Stream.changesWith(sameFeedback),
        Stream.runForEach((shown) =>
          shown === null
            ? FiberHandle.clear(expiry)
            : FiberHandle.run(
                expiry,
                Effect.sleep(shown.failed ? '10 seconds' : '5 seconds').pipe(
                  Effect.andThen(set({ feedback: '' })),
                ),
              ),
        ),
      );
    }).pipe(Effect.scoped);

    const host = ServerLifecycle.Host.of({
      launchServer,
      pollStatus: Effect.asVoid(startStatusRead),
      refresh,
      desktopInfo: Effect.fn('DesktopSession.desktopInfo')(function* (info: DesktopInfo) {
        const onboarding = yield* resumeOnboarding(info.configured);
        yield* set({ info, wow: info.wow || '', onboarding });
        if (!info.configured) yield* FiberSet.run(background, searchInstallations);
      }),
      addonUpdate: ({ wow, ...addon }) =>
        Effect.flatMap(current, ({ info }) =>
          info && info.wow === wow ? set({ info: { ...info, ...addon } }) : Effect.void,
        ),
      addonUpdating: (addonUpdating) => set({ addonUpdating }),
      error: (feedback) => set({ failed: true, feedback }),
      initializationError: (feedback) => set({ failed: true, feedback, loading: false }),
    });

    return {
      /** Runs the server lifecycle until the session is disposed. */
      mount: Effect.all(
        [
          expireFeedback,
          native
            ? ServerLifecycle.run.pipe(Effect.provideService(ServerLifecycle.Host, host))
            : set({ loading: false }),
        ],
        { concurrency: 'unbounded', discard: true },
      ),
      refresh,
      refreshAfterWrite,
      work,
      loadModels,
      /** A typed server request, such as `call((client) => client.auth.cancel())`. */
      call: serverCall,
      /** A server request as a write the store shows as busy: `work` over `call`. */
      write: <A, E extends ServerFailure>(
        label: string,
        request: (client: ServerClient) => Effect.Effect<A, E>,
        success?: string | null,
        target?: string,
      ) => work(label, serverCall(request), success, target),
      /**
       * Runs an operation for as long as the session lives, whatever started it:
       * a write a dialog started still finishes after the dialog closes.
       */
      detach: <A, E, R>(operation: Effect.Effect<A, E, R>) => FiberSet.run(detached, operation),
      /** Succeeds with none when the sign-in page could not be opened. */
      signIn: (profileId?: string, add = false) =>
        work(
          'Opening sign-in',
          serverCall((client) =>
            client.auth.start({
              payload: { profileId: profileId || undefined, newAccount: add },
            }),
          ).pipe(
            Effect.flatMap(({ authorizationUrl }) =>
              nativeCall('open_sign_in', { url: authorizationUrl }),
            ),
          ),
          'Continue in your browser. Wisp will update when sign-in completes.',
        ),
      searchInstallations,
      install: Effect.gen(function* () {
        if ((yield* current).detectingGame) return;
        yield* work(
          'Installing addon',
          Effect.gen(function* () {
            yield* nativeCall('install_addon', { wow: (yield* current).wow });
            yield* set({ info: yield* nativeCall('desktop_info') });
          }),
          'Addon installed. Restart WoW after the first installation; use /reload for updates.',
          'installation',
        );
      }),
      importPrevious: Effect.gen(function* () {
        const source = yield* nativeCall('pick_folder');
        if (!source) return;
        yield* work(
          'Importing previous installation',
          Effect.gen(function* () {
            yield* nativeCall('import_legacy', { source });
            yield* expectService;
            const info = yield* nativeCall('desktop_info');
            yield* Ref.set(loadedAccount, '');
            yield* set({ info, wow: info.wow || '' });
          }),
          'Imported chats, memory and protected credentials.',
        );
      }),
      showLogs: work(
        'Reading logs',
        nativeCall('read_logs').pipe(Effect.flatMap((logs) => set({ logs }))),
        null,
      ),
      setIntegration: (id: string, enabled: boolean) =>
        work(
          'Updating integration',
          serverCall((client) => client.mcps.setCapability({ payload: { id, enabled } })),
          'Integration updated.',
          id,
        ),
      setFeature: (id: string, enabled: boolean | null) =>
        work(
          'Updating experimental feature',
          serverCall((client) => client.features.set({ payload: { id, enabled } })),
          'Experimental feature updated.',
          'feature:' + id,
        ),
      panelAction: (panel: Panel, action: 'show' | 'hide' | 'remove') =>
        work(
          'Updating panel',
          serverCall((client) =>
            client.panels.action({
              payload: { action, id: panel.id, characterKey: panel.characterKey },
            }),
          ),
          'Panel updated.',
          panel.id,
        ),
      removeMcp: (server: Mcp) =>
        work(
          'Removing connection',
          serverCall((client) => client.mcps.remove({ payload: { name: server.name } })),
          'Connection removed.',
          'mcp:' + server.name,
        ),
      testMcp: (server: Mcp) =>
        work(
          'Testing ' + server.name,
          serverCall((client) =>
            Effect.flatMap(entered(mcpSetup, { server }), (payload) =>
              client.mcps.test({ payload }),
            ),
          ).pipe(
            Effect.flatMap((result) =>
              set({ feedback: `Connected. ${result.count} tools available.` }),
            ),
          ),
          undefined,
          'mcp:' + server.name,
        ),
      chooseFolder: work('Choosing folder', pickFolder, undefined, 'folder-picker'),
      setAppUpdate: Effect.fn('DesktopSession.setAppUpdate')(function* (version: string | null) {
        yield* Ref.set(appUpdate, version);
        yield* syncAppUpdate((yield* current).status?.appUpdate);
      }),
      /** Reports the page on screen; telemetry that fails is not retried. */
      reportScreen: (screen: string) =>
        nativeCall('telemetry_screen', { screen }).pipe(Effect.ignore),
      readSetting,
      changeSetting,
    };
  });
};

/**
 * The desktop session's operations as Effects: the store's writes (`work`),
 * its server requests (`call`), the status refresh and the rest. Components
 * hand an Effect that uses it to the store's `run`, which provides it.
 */
export class DesktopSession extends Context.Service<
  DesktopSession,
  Effect.Success<ReturnType<typeof makeSession>>
>()('@wisp/desktop/DesktopSession') {}

/**
 * An operation on the desktop session, such as
 * `withDesktopSession((session) => session.panelAction(panel, 'remove'))`.
 * It is `DesktopSession.use`, which React's hook rules mistake for `use`.
 */
export const withDesktopSession = <A, E, R>(
  operation: (session: DesktopSession['Service']) => Effect.Effect<A, E, R>,
) => Effect.flatMap(Effect.service(DesktopSession), operation);

function createDesktopSession() {
  let disposed = false;

  function update(patch: Partial<DesktopState>) {
    if (!disposed) desktopStore.setState(patch);
  }

  // The store's one runtime: every Effect of this session runs here, and
  // disposing it interrupts them, which stops the status poll and removes the
  // host listeners.
  const runtime = ManagedRuntime.make(
    Layer.effect(DesktopSession, makeSession(update)).pipe(Layer.provide(serverLayer)),
  );
  const operations = runtime.runSync(Effect.service(DesktopSession));

  /**
   * Runs a session operation for a component. It settles as the store's
   * Promise API always has: a failed call rejects with what the call rejected
   * with, and an operation the disposed session stopped settles with `stopped`.
   */
  function settle<A>(
    operation: Effect.Effect<A, DesktopCallError, DesktopSession>,
    stopped: A,
  ): Promise<A> {
    if (disposed) return Promise.resolve(stopped);
    return runtime
      .runPromiseExit(Effect.mapError(operation, rejection))
      .then((exit) =>
        Exit.isSuccess(exit)
          ? exit.value
          : Cause.hasInterruptsOnly(exit.cause)
            ? stopped
            : Promise.reject(Cause.squash(exit.cause)),
      );
  }

  return {
    dispose() {
      disposed = true;
      void runtime.dispose();
    },
    mount() {
      void settle(operations.mount, undefined);
    },
    actions: {
      /**
       * Runs an Effect a component hands the store, with `DesktopSession`
       * provided. It lives as long as the session, not the component: a write
       * started in a dialog still finishes, and refreshes, after the dialog
       * closes; disposing the session interrupts it. The Promise settles when
       * it ends, for callers such as a form that track a submission.
       */
      run: (effect: Effect.Effect<unknown, never, DesktopSession>) =>
        settle(Effect.asVoid(Effect.flatMap(operations.detach(effect), Fiber.join)), undefined),
      refresh: () => settle(operations.refresh, undefined),
      refreshAfterWrite: () => settle(operations.refreshAfterWrite, undefined),
      work: (
        label: string,
        action: () => Promise<unknown>,
        success?: string | null,
        target?: string,
      ) =>
        settle(
          Effect.map(operations.work(label, promised(action), success, target), Option.isSome),
          false,
        ),
      loadModels: () => settle(operations.loadModels, undefined),
      /** Resolves false when the sign-in page could not be opened. */
      signIn: (profileId?: string, add?: boolean) =>
        settle(Effect.map(operations.signIn(profileId, add), Option.isSome), false),
      searchInstallations: () => settle(operations.searchInstallations, undefined),
      install: () => settle(operations.install, undefined),
      importPrevious: () => settle(operations.importPrevious, undefined),
      /** Remember setup as done while the wizard still shows its last screen. */
      markOnboardingComplete() {
        completeOnboarding();
      },
      finishOnboarding() {
        completeOnboarding();
        update({ onboarding: false });
      },
      showLogs: () => settle(Effect.asVoid(operations.showLogs), undefined),
      setIntegration: (id: string, enabled: boolean) =>
        settle(Effect.asVoid(operations.setIntegration(id, enabled)), undefined),
      setFeature: (id: string, enabled: boolean | null) =>
        settle(Effect.asVoid(operations.setFeature(id, enabled)), undefined),
      panelAction: (panel: Panel, action: 'show' | 'hide' | 'remove') =>
        settle(Effect.asVoid(operations.panelAction(panel, action)), undefined),
      removeMcp(server: Mcp) {
        update({
          confirm: {
            label: `Remove “${server.name}”?`,
            action: operations.removeMcp(server),
          },
        });
      },
      testMcp: (server: Mcp) => settle(Effect.asVoid(operations.testMcp(server)), undefined),
      chooseFolder: () => settle(Effect.map(operations.chooseFolder, Option.isSome), false),
      selectFolder: (wow: string) => update({ wow }),
      dismissAddonReload: () => {
        const { info } = desktopStore.getState();
        if (info?.addonUpdateNotice === 'reload_required') {
          update({ info: { ...info, addonUpdateNotice: null } });
        }
      },
      setConfirmation: (confirm: Confirmation | null) => update({ confirm }),
      setBusy: (busy: string) => update({ busy }),
      /** Reads a native setting for a settings page that opens. */
      readSetting: (name: NativeSettingName) => {
        void settle(operations.readSetting(name), undefined);
      },
      /** Saves a native setting the player switched. */
      changeSetting: (name: NativeSettingName, value: boolean) => {
        void settle(operations.changeSetting(name, value), undefined);
      },
      /** The app update the updater found (null when none), announced in game. */
      setAppUpdate: (version: string | null) => {
        void settle(operations.setAppUpdate(version), undefined);
      },
      /** Reports the page on screen to telemetry. */
      reportScreen: (screen: string) => {
        void settle(operations.reportScreen(screen), undefined);
      },
      clearFeedback: () => update({ feedback: '' }),
    },
  };
}

let session = createDesktopSession();
export const desktopStore = createStore(() => ({ ...initialState, actions: session.actions }));

export function mountDesktop() {
  const mounted = session;
  mounted.mount();
  return () => {
    mounted.dispose();
    session = createDesktopSession();
    desktopStore.setState({ ...initialState, actions: session.actions }, true);
  };
}
