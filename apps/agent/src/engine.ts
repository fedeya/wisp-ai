// @effect-migrated
import { Cause, Context, Effect, Fiber, Layer, Queue, Schema, Scope, Stream } from 'effect';
import { v7 as uuidv7 } from 'uuid';
import { EngineConfig } from './contract/engine-config.ts';
import { SessionModels } from './models/session-models.ts';
import { compactHistory } from './execution/compaction.ts';
import { errorText, type HostError } from './contract/errors.ts';
import { ModelError } from './models/errors.ts';
import { CompactionFailed, turnCause, type TurnError } from './execution/errors.ts';
import { runTurn } from './execution/turn.ts';
import type { Emit, EngineEvent } from './execution/turn-events.ts';
import type { TurnInput } from './execution/turn-input.ts';
import * as MemoryHistory from './session/memory-history.ts';
import * as SessionHistory from './session/session-history.ts';
import type { HistoryError } from './session/session-history.ts';
import { TurnToolbox } from './execution/turn-toolbox.ts';
import * as TheWoWDB from './integrations/thewowdb/thewowdb.ts';
import * as WebFetch from './integrations/web/web-fetch.ts';
import * as Wisp from './wisp/wisp-agent.ts';

export type { ModelMessage } from 'ai';
export { EngineConfig, type EngineHost, type ToolStubOutcome } from './contract/engine-config.ts';
export { Mcp } from './integrations/mcp/tools.ts';
export { SessionModels, type SelectedModel } from './models/session-models.ts';
export { compactionSplit, estimateTokens } from './execution/compaction.ts';
export { HostError } from './contract/errors.ts';
export { ModelError } from './models/errors.ts';
export { CompactionFailed, type TurnError } from './execution/errors.ts';
export type { EngineEvent } from './execution/turn-events.ts';
export type { TurnInput } from './execution/turn-input.ts';
export { stepUsage } from './execution/usage.ts';
export type { ReplayTarget } from './session/replay.ts';
export {
  HistoryError,
  HistoryStore,
  type LoadedHistory,
  type LoggedMessage,
  type SessionStart,
  type StoredRow,
  type TokenUsage,
} from './session/session-history.ts';
export { MemoryHistory, SessionHistory };
export {
  FORMAT as SESSION_FORMAT,
  type Compaction,
  type ContextBlock,
  type Entry,
  type HistoryLine,
  type Message,
  type StoredMessage,
} from './session/session-message.ts';
export { TurnToolbox, type TurnTools } from './execution/turn-toolbox.ts';
export { TOOL_CALL, TOOL_SEARCH, searchTools } from './execution/turn-tools.ts';
export { WispAgent } from './wisp/wisp-agent.ts';

/** A program's events as a stream that ends with it, or fails with its error. */
const eventStream = <E>(program: (emit: Emit) => Effect.Effect<unknown, E>) =>
  Stream.callback<EngineEvent, E>((queue) =>
    Queue.into(queue)(program((event) => Queue.offer(queue, event))),
  );

/** The agent: runs a session's turns and compactions as event streams. */
export class AgentEngine extends Context.Service<
  AgentEngine,
  {
    /** Loads instructions and skills ahead of the first turn. */
    readonly preload: Effect.Effect<void, HostError>;
    readonly send: (
      session: string,
      chatId: string,
      input: TurnInput,
    ) => Stream.Stream<EngineEvent, TurnError>;
    /** Summarizes a session's older history now, as a long one would be before its next turn. */
    readonly compact: (session: string) => Stream.Stream<EngineEvent, TurnError | CompactionFailed>;
    readonly end: (session: string) => Effect.Effect<void, HistoryError>;
  }
>()('@wisp/agent/AgentEngine') {
  static readonly layer = Layer.effect(
    AgentEngine,
    Effect.gen(function* () {
      const { stub } = yield* EngineConfig;
      const history = yield* SessionHistory.Service;
      const wisp = yield* Wisp.WispAgent;
      const models = yield* SessionModels;
      const toolbox = yield* TurnToolbox;
      const turnDependencies = { stub, history, wisp, models, toolbox };

      const compactNow = Effect.fn('AgentEngine.compactNow')(function* (
        session: string,
        emit: Emit,
      ) {
        const selected = yield* models.selected(session);
        const model = yield* models.model(session, selected, false);
        const loaded = yield* history.load(session);
        if (!(yield* compactHistory(history, session, loaded, model, selected.model, emit))) {
          return yield* new CompactionFailed();
        }
      });

      return AgentEngine.of({
        preload: Effect.asVoid(wisp.content),
        send: (session, chatId, input) =>
          eventStream((emit) => runTurn(turnDependencies, session, chatId, input, emit)),
        compact: (session) => eventStream((emit) => compactNow(session, emit)),
        end: (session) => history.delete(session),
      });
    }),
  );
}

/** Internal agent services. The caller supplies the host implementations. */
export const layer = AgentEngine.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Wisp.layer,
      SessionModels.layer,
      TurnToolbox.layer.pipe(Layer.provide([WebFetch.layer, TheWoWDB.fetchLayer])),
    ),
  ),
);

/**
 * A turn that failed, as its host reads it: `message` says why, `cause` is the
 * error behind it (a host call's, the model's or the log's), and `reason` says
 * how a failed model call failed.
 */
export class TurnFailed extends Schema.TaggedError<TurnFailed>()('TurnFailed', {
  message: Schema.String,
  reason: Schema.optionalKey(ModelError.fields.reason),
  cause: Schema.Defect(),
}) {}

/** What failed a turn, as `TurnFailed`; an interruption stays one. */
const turnFailed = <E>(cause: Cause.Cause<E>): Effect.Effect<never, TurnFailed> => {
  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.interrupt;
  }
  const failure = Cause.squash(cause);
  const error = turnCause(failure);
  return Effect.fail(
    new TurnFailed({
      message: error instanceof Error ? error.message : errorText(error),
      ...(failure instanceof ModelError ? { reason: failure.reason } : {}),
      cause: error,
    }),
  );
};

/** The engine as its host runs it: each turn is a stream the host reads in its own fiber. */
export interface EngineRuntime {
  readonly newSessionId: () => string;
  /** Loads instructions and skills ahead of the first turn. */
  readonly preload: Effect.Effect<void, HostError>;
  /**
   * A turn's events. Running the stream runs the turn and interrupting it
   * stops the turn; it ends when the turn completes and fails when it fails.
   */
  readonly send: (
    session: string,
    input: TurnInput,
    chatId: string,
  ) => Stream.Stream<EngineEvent, TurnFailed>;
  readonly end: (session: string) => Effect.Effect<void, HistoryError>;
}

/**
 * A composed engine layer for the server's turn runner. The layer starts
 * building in the background, in a fiber of its own, so a caller that is
 * interrupted does not cancel it; closing the scope interrupts the build, then
 * closes the layer and its MCP connections.
 */
export const make = Effect.fnUntraced(function* (
  engine: Layer.Layer<AgentEngine>,
): Effect.fn.Return<EngineRuntime, never, Scope.Scope> {
  const layerScope = yield* Scope.fork(yield* Scope.Scope, 'sequential');
  const building = yield* Layer.buildWithMemoMap(engine, yield* Layer.makeMemoMap, layerScope).pipe(
    Effect.forkIn(layerScope),
  );
  const services = Fiber.join(building);
  const withEngine = <A, E>(use: (engine: AgentEngine['Service']) => Effect.Effect<A, E>) =>
    Effect.flatMap(services, (context) =>
      use(Context.get(context, AgentEngine)).pipe(Effect.provideContext(context)),
    );

  return {
    newSessionId: () => uuidv7(),
    preload: withEngine((agent) => agent.preload),
    send: (session, input, chatId) =>
      Stream.unwrap(
        Effect.map(
          // An engine that failed to build fails the turn.
          Effect.catchCause(services, turnFailed),
          // The turn runs with the engine's services and logging.
          (context) =>
            Context.get(context, AgentEngine)
              .send(session, chatId, input)
              .pipe(
                Stream.catchCause((cause) => Stream.fromEffect(turnFailed(cause))),
                Stream.tapError((failed) =>
                  Effect.logWarning('Agent turn failed').pipe(
                    Effect.annotateLogs({
                      event: 'agent.turn_failed',
                      ...(failed.reason ? { reason: failed.reason } : {}),
                      error: failed.message,
                    }),
                  ),
                ),
                Stream.provideContext(context),
              ),
        ),
      ),
    end: (session) => withEngine((agent) => agent.end(session)),
  };
});
