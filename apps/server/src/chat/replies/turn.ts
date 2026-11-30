// @effect-migrated
import { Clock, Context, Deferred, Duration, Effect, Option } from 'effect';
import type { EngineEvent } from '@wisp/agent/engine';
import type { ReplyPresentation } from '@wisp/agent/contract/reply-presentation';
import { SessionState, withoutReplyPreviews, withReplyPreviews } from '#/session';
import type { Chat } from '#/session';
import { applyEvent } from '../events.ts';
import { PresentationRejected, ReplyProjection, turnFinished } from './projection.ts';

/** How long a presentation call waits for the event that requests it. */
const REQUEST_TIMEOUT = Duration.seconds(5);
/** A presentation call whose requesting event did not arrive in time. */
const requestTimedOut = new PresentationRejected({
  message:
    'The reply did not request this presentation within ' +
    Duration.toSeconds(REQUEST_TIMEOUT) +
    ' seconds.',
});

/**
 * The reply of one turn: the turn's chat in `SessionState` and the projection
 * of the engine's events into it. The runner builds one for each turn. Its
 * presentation calls wait until the event that requests them, the turn's
 * `finish`, or the next projection turn; closing the turn leaves them to the
 * turn's signal, so an interrupted call reports the interruption.
 */
export class TurnReply extends Context.Service<
  TurnReply,
  {
    /** The turn's chat as the session holds it now, or as the turn last saw it once deleted. */
    readonly chat: Effect.Effect<Chat>;
    /**
     * Stores what `f` makes of the turn's chat without telling the
     * subscribers, who hear of it with the next commit. A chat the session
     * dropped is changed as the turn last saw it, as an object edited in
     * place was.
     */
    readonly edit: (f: (chat: Chat) => Chat) => Effect.Effect<Chat>;
    /**
     * Applies one of the engine's events at the clock's time and wakes the
     * presentation calls it requests. Says whether the chat changed visibly.
     */
    readonly apply: (event: EngineEvent) => Effect.Effect<boolean>;
    /**
     * Accepts the presentation a call of this turn sends, once the event that
     * requests it has arrived: within five seconds, and before the turn
     * finishes.
     */
    readonly accept: (
      callId: string,
      input: unknown,
    ) => Effect.Effect<ReplyPresentation, PresentationRejected>;
    /**
     * Stores new previews of the messages that changed, a streaming one at
     * most every 600 ms of the clock unless `force`, without telling the
     * subscribers, who hear of them with the next commit. Says whether any did.
     */
    readonly flush: (force?: boolean) => Effect.Effect<boolean>;
    /** Finishes the reply's streams and presentations; calls still waiting fail. */
    readonly finish: Effect.Effect<void>;
    /** The projection, for what the runner reads of it: revisions, streams, content. */
    readonly projection: ReplyProjection;
  }
>()('@wisp/server/chat/replies/TurnReply') {}

/** The reply of the turn on `chat`, until the scope closes, which drops its previews. */
export const make = Effect.fnUntraced(function* (chat: Chat) {
  const session = yield* SessionState;
  const projection = new ReplyProjection();
  const id = chat.id;
  let latest = chat;
  // Once the turn is over its messages show themselves, as they were last
  // published, so a change made to one after the turn shows as it is. The
  // next tell carries it.
  yield* Effect.addFinalizer(() => session.stage((state) => withoutReplyPreviews(state, id)));
  /** Presentation calls waiting for their requesting event, in the projection turn they wait in. */
  let waiting = new Map<string, Deferred.Deferred<void>>();
  /** Fails with `turnFinished` once the projection turn it belongs to finishes. */
  let ended = yield* Deferred.make<never, PresentationRejected>();
  let turn = projection.turn;

  /** Tells the waiting calls what the projection's last change means for them. */
  const wake = Effect.gen(function* () {
    if (projection.turn !== turn) {
      // A new projection turn began, which finished the one they waited in.
      yield* Deferred.fail(ended, turnFinished);
      waiting = new Map();
      ended = yield* Deferred.make<never, PresentationRejected>();
      turn = projection.turn;
    }
    if (projection.ended) {
      yield* Deferred.fail(ended, turnFinished);
    }
    for (const [callId, request] of waiting) {
      if (projection.isRequested(callId)) {
        waiting.delete(callId);
        yield* Deferred.succeed(request, undefined);
      }
    }
  });

  // The chat and its previews change together.
  const edit = (f: (chat: Chat) => Chat) =>
    Effect.map(
      session.stageReply(id, f, () => projection.previews()),
      Option.match({
        onNone: () => {
          latest = f(latest);
          return latest;
        },
        onSome: (chat) => {
          latest = chat;
          return chat;
        },
      }),
    );

  return TurnReply.of({
    chat: Effect.map(session.get, (state) => {
      latest = state.chats.find((chat) => chat.id === id) ?? latest;
      return latest;
    }),
    edit,
    apply: Effect.fn('TurnReply.apply')(function* (event: EngineEvent) {
      const now = yield* Clock.currentTimeMillis;
      let changed = false;
      yield* edit((chat) => {
        const applied = applyEvent(chat, event, projection, now);
        changed = applied.changed;
        return applied.chat;
      });
      yield* wake;
      return changed;
    }),
    accept: Effect.fn('TurnReply.accept')(function* (callId: string, input: unknown) {
      const turnEnded = ended;
      if (yield* Deferred.isDone(turnEnded)) {
        return yield* Deferred.await(turnEnded);
      }
      if (!projection.isRequested(callId)) {
        const request = waiting.get(callId) ?? (yield* Deferred.make<void>());
        waiting.set(callId, request);
        yield* Deferred.await(request).pipe(
          Effect.raceFirst(Deferred.await(turnEnded)),
          Effect.timeoutOrElse({
            duration: REQUEST_TIMEOUT,
            orElse: () => Effect.fail(requestTimedOut),
          }),
        );
        if (yield* Deferred.isDone(turnEnded)) {
          return yield* Deferred.await(turnEnded);
        }
      }
      return yield* Effect.fromResult(projection.reserve(callId, input));
    }),
    flush: Effect.fn('TurnReply.flush')(function* (force = false) {
      const changed = projection.flush(yield* Clock.currentTimeMillis, force);
      if (changed) {
        const previews = projection.previews();
        yield* session.stage((state) => withReplyPreviews(state, id, previews));
      }
      return changed;
    }),
    finish: Effect.andThen(
      edit((chat) => projection.finish(chat)),
      wake,
    ),
    projection,
  });
});
