// @effect-migrated allow=effectRuns: a turn's result is a Promise its host awaits, run outside the engine's fibers so closing the engine does not reject it
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Queue,
  Scope,
  Stream,
} from 'effect';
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

export interface EngineResult {
  status: 'completed' | 'failed' | 'cancelled';
  error?: { message?: string };
  /** For a failed model call, how it failed (`ModelError`). */
  reason?: ModelError['reason'];
}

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

/** Completes when `signal` aborts. */
const aborted = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const abort = () => resume(Effect.void);
    signal.addEventListener('abort', abort, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', abort));
  });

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

/** How a turn's stream ended, as the host reads it. */
function settled(exit: Exit.Exit<unknown, unknown>, signal: AbortSignal): EngineResult {
  if (signal.aborted || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))) {
    return { status: 'cancelled' };
  }
  if (Exit.isSuccess(exit)) {
    return { status: 'completed' };
  }
  const failure = Cause.squash(exit.cause);
  const error = turnCause(failure);
  return {
    status: 'failed',
    error: error instanceof Error ? error : { message: errorText(error) },
    ...(failure instanceof ModelError ? { reason: failure.reason } : {}),
  };
}

/** A turn for a host that reads it without Effect. */
export interface EngineRun {
  /** The turn's events, once; iterating them runs it. */
  readonly events: AsyncIterable<EngineEvent>;
  /** Settles when the events end; it never rejects. */
  readonly result: Promise<EngineResult>;
}

/** The engine for hosts that read each turn as an async iterable and a Promise. */
export interface EngineRuntime {
  readonly newSessionId: () => string;
  /** Loads instructions and skills ahead of the first turn. */
  readonly preload: Effect.Effect<void, HostError>;
  /** Starts a turn; events stream once and the result settles when they end. */
  readonly send: (
    session: string,
    input: TurnInput,
    signal: AbortSignal,
    chatId: string,
  ) => EngineRun;
  readonly end: (session: string) => Promise<void>;
}

/**
 * A composed engine layer for hosts that read its turns as async iterables and
 * Promises: the server's turn runner and the evals. The layer starts building
 * in the background, on its own, as a runtime of its own would; closing the
 * scope interrupts the build and the `end` calls still running, then closes
 * the layer and its MCP connections.
 */
export const make = Effect.fnUntraced(function* (
  engine: Layer.Layer<AgentEngine>,
): Effect.fn.Return<EngineRuntime, never, Scope.Scope> {
  const layerScope = yield* Scope.fork(yield* Scope.Scope, 'sequential');
  const fibers = yield* FiberSet.make();
  const runPromise = yield* FiberSet.runtimePromise(fibers)();
  const building = yield* FiberSet.run(
    fibers,
    Layer.buildWithMemoMap(engine, yield* Layer.makeMemoMap, layerScope),
  );
  const services = Fiber.join(building);
  const settledWith = Effect.runPromiseWith(yield* Effect.context<never>());
  const withEngine = <A, E>(use: (engine: AgentEngine['Service']) => Effect.Effect<A, E>) =>
    Effect.flatMap(services, (context) =>
      use(Context.get(context, AgentEngine)).pipe(Effect.provideContext(context)),
    );

  return {
    newSessionId: () => uuidv7(),
    preload: withEngine((agent) => agent.preload),
    send: (session, input, signal, chatId) => {
      const result = Deferred.makeUnsafe<EngineResult>();
      const settle = (exit: Exit.Exit<unknown, unknown>) =>
        Deferred.succeed(result, settled(exit, signal));
      // The turn runs with the engine's services and logging, as its own runtime would.
      const turn = (context: Context.Context<AgentEngine>) =>
        Context.get(context, AgentEngine)
          .send(session, chatId, input)
          .pipe(
            Stream.interruptWhen(aborted(signal)),
            Stream.onExit((exit) => {
              const outcome = settled(exit, signal);
              return Effect.andThen(
                settle(exit),
                outcome.status === 'failed'
                  ? Effect.logWarning('Agent turn failed').pipe(
                      Effect.annotateLogs({
                        event: 'agent.turn_failed',
                        ...(outcome.reason ? { reason: outcome.reason } : {}),
                        error: errorText(outcome.error),
                      }),
                    )
                  : Effect.void,
              );
            }),
            Stream.catchCause(() => Stream.empty),
            Stream.provideContext(context),
          );
      const events = Stream.unwrap(Effect.map(services, turn)).pipe(
        // An engine that failed to build fails the turn.
        Stream.catchCause((cause) =>
          Stream.drain(Stream.fromEffect(settle(Exit.failCause(cause)))),
        ),
      );
      return {
        events: Stream.toAsyncIterable(events),
        // Outside `fibers`, so closing the scope does not reject it.
        result: settledWith(Deferred.await(result)),
      };
    },
    end: (session) => runPromise(withEngine((agent) => agent.end(session))),
  };
});
