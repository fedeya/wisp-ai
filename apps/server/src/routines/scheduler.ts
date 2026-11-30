// @effect-migrated
import { Clock, Duration, Effect, FiberHandle, Layer, Option, Schedule } from 'effect';
import { CapabilitySettings } from '#/capabilities';
import { SessionState } from '#/session';
import type { Chat, RoutinePresence } from '#/session';
import { TurnRunner } from '#/turns';
import { newChat } from '#/chat';
import { errorMessage } from '#/platform/errors';
import { createRoutineGate, routineFingerprint } from './routine-gate.ts';
import { RoutineRepository } from './repo.ts';

/** How often the scheduler looks for a routine that is due. */
const TICK_INTERVAL = Duration.seconds(3);

/** How long the addon's routine presence counts as current. */
const PRESENCE_TTL_MS = 45_000;

const logDispatchFailure = (error: unknown) =>
  Effect.logError('Routine dispatch failed').pipe(
    Effect.annotateLogs({ event: 'routine.dispatch_failed', error: errorMessage(error) }),
  );

/**
 * Runs the routines that are due as read-only turns, one at a time, while
 * the character the addon reports is ready for them. A tick every 3 seconds
 * looks for one; while a routine runs no tick starts another, and a tick
 * that ran past its 3 seconds is followed by the next one at once, without
 * the missed ticks piling up. Closing the scope stops the ticks
 * after the routine that is running has finished.
 */
export const start = Effect.fn('RoutineScheduler.start')(function* () {
  const routines = yield* RoutineRepository;
  const session = yield* SessionState;
  const capabilities = yield* CapabilitySettings;
  const turns = yield* TurnRunner;
  const gate = createRoutineGate();

  const dispatch = Effect.fnUntraced(function* (presence: RoutinePresence) {
    const claim = yield* routines.claim(presence.identity);
    if (Option.isNone(claim)) {
      return;
    }
    const claimed = claim.value;
    if (!(yield* turns.accepting)) {
      yield* routines.defer(claimed.run.id, claimed.event);
      return;
    }
    const fingerprint = routineFingerprint(presence.context, (yield* session.get).questRevision);
    const quietKey = JSON.stringify([
      presence.identity,
      claimed.routine.id,
      claimed.routine.updatedAt,
    ]);
    if (
      gate.unchanged(quietKey, claimed.event.event, fingerprint, yield* Clock.currentTimeMillis)
    ) {
      yield* routines.skip(claimed.run.id);
      return;
    }
    const chat: Chat = {
      ...newChat(
        claimed.run.id,
        (yield* session.get).activeTransport,
        yield* Clock.currentTimeMillis,
      ),
      routineId: claimed.routine.id,
      proactive: true,
      titleGenerated: true,
      title: claimed.routine.title + ' · ' + new Date(claimed.run.startedAt).toLocaleString(),
    };
    // Staged: the turn that runs it tells the subscribers as it begins.
    yield* session.stage((state) => ({ ...state, chats: [...state.chats, chat] }));
    const current = yield* session.get;
    const due =
      presence.session === current.activeTransport &&
      !current.chats.some((c) => c.id !== chat.id && c.status === 'working') &&
      !!current.routinePresence?.ready &&
      (yield* capabilities.enabled('tool:manage_routine')) &&
      (yield* routines.list(presence.identity)).some(
        (r) =>
          r.id === claimed.routine.id && r.enabled && r.updatedAt === claimed.routine.updatedAt,
      );
    if (!due) {
      yield* session.stage((state) => ({
        ...state,
        chats: state.chats.filter((c) => c.id !== chat.id),
      }));
      yield* routines.defer(chat.id, claimed.event);
      return;
    }
    const ran = yield* turns.run({
      chat,
      text:
        'Run this user-requested routine as read-only advice. Verify current state; the event may have been delayed. Routine instruction: ' +
        claimed.routine.instruction +
        '\nTrigger data: ' +
        JSON.stringify(claimed.event) +
        '\nPrevious recommendations (historical, not current state): ' +
        JSON.stringify(claimed.previous),
      context: presence.context,
    });
    const summary = ran.messages
      .filter((m) => m.role === 'assistant' || m.role === 'system')
      .map((m) => m.text)
      .join('\n');
    const status =
      ran.status === 'interrupted'
        ? 'interrupted'
        : ran.status === 'error'
          ? 'error'
          : ran.status === 'cancelled'
            ? 'cancelled'
            : ran.tipSkipped
              ? 'no_tip'
              : 'done';
    const finishedAt = yield* Clock.currentTimeMillis;
    gate.finished(
      quietKey,
      status,
      fingerprint,
      status === 'error' && (yield* turns.endedOnUsageLimit(chat)),
      finishedAt,
    );
    yield* routines.finish(chat.id, status, summary);
  });

  const tick = Effect.gen(function* () {
    const state = yield* session.get;
    const now = yield* Clock.currentTimeMillis;
    if (
      gate.paused(now) ||
      !(yield* turns.accepting) ||
      !(yield* capabilities.enabled('tool:manage_routine')) ||
      state.chats.some((c) => c.status === 'working')
    ) {
      return;
    }
    const presence = state.routinePresence;
    if (
      !presence?.ready ||
      presence.session !== state.activeTransport ||
      presence.identity !== state.currentCharacterKey ||
      now - presence.at > PRESENCE_TTL_MS
    ) {
      return;
    }
    // A dispatch that started finishes, so its claimed run is never left running.
    yield* dispatch(presence).pipe(
      Effect.catch(logDispatchFailure),
      Effect.catchDefect(logDispatchFailure),
      // The routine's run and its chat changed.
      Effect.ensuring(session.commit),
      Effect.uninterruptible,
    );
  });

  const loop = yield* FiberHandle.make();
  yield* FiberHandle.run(loop, tick.pipe(Effect.schedule(Schedule.fixed(TICK_INTERVAL))));
});

/** The scheduler, ticking from when the layer is built until it closes. */
export const layer = Layer.effectDiscard(start());
