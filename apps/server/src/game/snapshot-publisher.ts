// @effect-migrated
import {
  Array as Arr,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schedule,
  Stream,
} from 'effect';
import type { Connection } from '@wisp/wow-bridge';
import { CapabilitySettings, IntegrationState } from '#/capabilities';
import { defaultModel } from '#/chat';
import { Features } from '#/features';
import { AppVersion } from '#/platform/app-version';
import { AppConfig } from '#/platform/config';
import { errorMessage } from '#/platform/errors';
import { SessionState, type Session } from '#/session';
import type { Settings } from '#/settings';
import { EngineReady, ReplyPublisher } from '#/turns';
import { PanelRepository } from '#/panels';
import { RoutineRepository } from '#/routines';
import { buildAddonSnapshot, type AddonSnapshotInputs } from './addon-snapshot.ts';
import { addonVersionFromToc } from './addon-version.ts';
import { AppUpdate } from './app-update.ts';
import { GameConnection } from './connection.ts';
import * as PublishScheduler from './publish-scheduler.ts';

/**
 * Publishes the addon snapshot to the current transport: after each change of
 * `SessionState` and of the other sources' change streams, coalesced by
 * `PublishScheduler`, and when told that something else the snapshot shows
 * changed.
 */
export class SnapshotPublisher extends Context.Service<
  SnapshotPublisher,
  {
    /**
     * Something the snapshot shows that has no change stream changed: the
     * flags, the app update, whether the agent is ready, or what the game
     * reported. Publishes with the next coalesced snapshot. Each source moves
     * to a change stream of its own as it migrates.
     */
    readonly invalidate: Effect.Effect<void>;
    /**
     * Publishes now, skipping the coalescing window. Call it after the update
     * it should show: the snapshot is built from the session as it is.
     */
    readonly flush: Effect.Effect<void>;
  }
>()('@wisp/server/game/SnapshotPublisher') {}

export interface SnapshotSources {
  /** The transport to publish to, if WoW is connected. */
  readonly transport: Effect.Effect<Option.Option<Pick<Connection, 'publish'>>>;
  /** Everything the snapshot shows besides the session, read at publish time. */
  readonly inputs: Effect.Effect<Omit<AddonSnapshotInputs, 'state'>>;
  /**
   * The change streams of what `inputs` reads, such as the panels, routines
   * and capabilities: each element marks the snapshot stale as `invalidate`
   * does. Each is subscribed to before `make` returns.
   */
  readonly changes: readonly Stream.Stream<unknown>[];
}

/** The session the last snapshot showed, and whether a flush or the scheduler published it. */
interface Published {
  readonly session: Session;
  readonly by: 'flush' | 'schedule';
}

/**
 * A publisher of the snapshot of the `SessionState` it is given, subscribed
 * to its changes before this returns. Its work stops when the scope closes.
 */
export const make = Effect.fn('SnapshotPublisher.make')(function* (sources: SnapshotSources) {
  const session = yield* SessionState;
  const scope = yield* Effect.scope;
  // Stale until a snapshot is written: no transport yet, or nothing published.
  const dirty = yield* Ref.make(true);
  const published = yield* Ref.make(Option.none<Published>());

  const publish = (by: Published['by']) =>
    Effect.gen(function* () {
      const transport = yield* sources.transport;
      const state = yield* session.get;
      if (Option.isNone(transport) || !(yield* Ref.get(dirty)) || !state.activeTransport) {
        return;
      }
      yield* Ref.set(dirty, false);
      yield* Ref.set(published, Option.some({ session: state, by }));
      const snapshot = buildAddonSnapshot({ state, ...(yield* sources.inputs) });
      // Written beside the publisher, which does not wait for the addon's disk.
      yield* transport.value
        .publish(snapshot)
        .pipe(Effect.forkIn(scope, { startImmediately: true }));
    });

  const scheduler = yield* PublishScheduler.make(publish('schedule'));
  const invalidate = Ref.set(dirty, true).pipe(Effect.andThen(scheduler.schedule));

  // Each change marks the snapshot stale and schedules it, as `changed()` did.
  // The subscription usually hears about a change as it is stored, but when it
  // hears later, a publish may already have shown it: then the scheduler's
  // publish needs nothing more, and a flush keeps the coalescing window that
  // its change opened.
  const heard = (changes: Arr.NonEmptyReadonlyArray<Session>) =>
    Effect.gen(function* () {
      const latest = Arr.lastNonEmpty(changes);
      const last = yield* Ref.get(published);
      if (Option.isNone(last) || last.value.session !== latest) {
        return yield* invalidate;
      }
      if (last.value.by === 'flush') {
        yield* scheduler.schedule;
      }
    });
  yield* session.changes.pipe(
    Stream.runForEachArray(heard),
    Effect.forkScoped({ startImmediately: true }),
  );
  // What the other sources changed shows with the next coalesced snapshot.
  yield* Effect.forEach(
    sources.changes,
    (changes) =>
      changes.pipe(
        Stream.runForEach(() => invalidate),
        Effect.forkScoped({ startImmediately: true }),
      ),
    { discard: true },
  );

  // Polls what has no event: a snapshot still stale because there was no transport.
  yield* Stream.fromSchedule(Schedule.fixed(PublishScheduler.PUBLISH_MIN_INTERVAL_MS)).pipe(
    Stream.runForEach(() =>
      Ref.get(dirty).pipe(Effect.flatMap((stale) => (stale ? scheduler.schedule : Effect.void))),
    ),
    Effect.forkScoped,
  );

  return SnapshotPublisher.of({
    invalidate,
    flush: Ref.set(dirty, true).pipe(Effect.andThen(publish('flush'))),
  });
});

/**
 * The publisher of the server's snapshot to the running transport. Besides
 * the session, the snapshot shows the character's panels and routines, the
 * capabilities and flags, the app update and whether the agent is ready, and
 * each of those marks it stale when it changes. A health check that stopped
 * counting a report does too.
 */
export const layer = Layer.effect(
  SnapshotPublisher,
  Effect.gen(function* () {
    const connection = yield* GameConnection;
    const session = yield* SessionState;
    const ready = yield* EngineReady;
    const appUpdate = yield* AppUpdate;
    const { version: bridgeVersion } = yield* AppVersion;
    const { paths } = yield* AppConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const panels = yield* PanelRepository;
    const routines = yield* RoutineRepository;
    const capabilities = yield* CapabilitySettings;
    const integrations = yield* IntegrationState;
    const features = yield* Features;
    const chatModel = Effect.provideContext(
      defaultModel,
      yield* Effect.context<Settings | SessionState>(),
    );
    const expectedAddonVersion = yield* fs
      .readFileString(path.join(paths.root, 'addon/WispAI/WispAI.toc'))
      .pipe(
        Effect.map(addonVersionFromToc),
        Effect.orElseSucceed(() => undefined),
      );
    // A saved override changed a flag: the agent reads it on its next turn, the
    // addon on its next snapshot and the desktop on its next status poll. The
    // capabilities read the flags from `Features`, so they only need publishing.
    const flagsPublished = features.changes.pipe(
      Stream.mapEffect(() =>
        capabilities.publish.pipe(
          Effect.catch((error) =>
            Effect.logWarning('Feature flags could not reach the agent').pipe(
              Effect.annotateLogs({ event: 'features.publish_failed', error: errorMessage(error) }),
            ),
          ),
        ),
      ),
    );
    return yield* make({
      transport: connection.current,
      // A routine or panel read that fails is a defect here, as the routine's throw was before.
      inputs: Effect.gen(function* () {
        const { currentCharacterKey: character, modelCatalog: catalog } = yield* session.get;
        const model = yield* chatModel;
        return {
          connected: ready.isOpen(),
          bridgeVersion,
          expectedAddonVersion,
          appUpdateVersion: yield* Ref.get(appUpdate),
          contextWindowTokens: catalog.find((m) => m.slug === model)?.contextWindow,
          defaultModel: model,
          panels: character ? yield* Effect.orDie(panels.list(character)) : [],
          routines: character ? yield* Effect.orDie(routines.list(character)) : [],
          routineRuns: character
            ? yield* Effect.orDie(
                routines.history({ characterKey: character, includeSilent: false, limit: 50 }),
              )
            : [],
          routinesAllowed: !!character && (yield* capabilities.enabled('tool:manage_routine')),
          capabilities: yield* capabilities.snapshot,
          features: yield* features.values,
        };
      }),
      changes: [
        capabilities.changes,
        panels.changes,
        routines.changes,
        flagsPublished,
        integrations.healthChecks,
        // The agent finished loading.
        Stream.fromEffect(ready.await),
      ],
    });
  }),
);

/** The turn runner's publish, which skips the coalescing window: `SnapshotPublisher.flush`. */
export const replyPublisherLayer = Layer.effect(
  ReplyPublisher,
  Effect.gen(function* () {
    return ReplyPublisher.of({ publishNow: (yield* SnapshotPublisher).flush });
  }),
);
