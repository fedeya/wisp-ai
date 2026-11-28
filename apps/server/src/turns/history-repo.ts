// @effect-migrated
import { and, asc, desc, eq, gte, isNotNull, max, ne, notInArray, sql } from 'drizzle-orm';
import { Clock, Context, Effect, Layer, Schema } from 'effect';
import { v7 as uuidv7 } from 'uuid';
import { FORMAT as SESSION_FORMAT, type Entry } from '@wisp/agent/session-message';
import {
  HistoryError,
  HistoryStore,
  type SessionStart,
  type StoredRow,
  type TokenUsage,
} from '@wisp/agent/session-history';
import { SqlDatabase } from '@wisp/db/sql-database';
import type { SqlOrm } from '@wisp/db/sql-database';
import { agentEntries, agentSessions, chatInstanceState } from '@wisp/db/schema';
import { AppVersion } from '#/platform/app-version';

/** How entries' `data` is encoded: Wisp's session format (`@wisp/agent/session-message`). */
export const AGENT_MESSAGE_FORMAT = SESSION_FORMAT;

/** Reading or writing an agent session's history failed. */
export class AgentHistoryError extends Schema.TaggedError<AgentHistoryError>()(
  'AgentHistoryError',
  {
    operation: Schema.Literals(['begin', 'load', 'append', 'addUsage', 'delete', 'prune']),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not ${this.operation} the agent history`;
  }
}

/** What the history reads of a compaction entry; the engine owns the rest of the format. */
const decodeCompaction = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ keptFrom: Schema.Number, summary: Schema.optional(Schema.String) }),
  ),
);
/** An entry's data, which the engine decodes. */
const decodeData = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Each agent session's model-facing history, as one ordered log in the
 * application database next to the visible conversation. Messages are kept
 * for the life of the session: a compaction is a log entry saying where the
 * model's reading starts and what summarizes the messages before it.
 */
export class AgentHistory extends Context.Service<
  AgentHistory,
  {
    /** Starts the session on its chat's first turn; later turns record their model. */
    readonly begin: (
      session: string,
      start: SessionStart,
    ) => Effect.Effect<void, AgentHistoryError>;
    /** The latest compaction's summary and the messages from where it keeps them. */
    readonly load: (
      session: string,
    ) => Effect.Effect<{ summary?: string; rows: StoredRow[] }, AgentHistoryError>;
    /**
     * Logs entries after the last one. The log only grows: a compaction or
     * another write that lands in between keeps its place instead of being
     * overwritten.
     */
    readonly append: (
      session: string,
      entries: readonly Entry[],
      model: string,
    ) => Effect.Effect<void, AgentHistoryError>;
    /** Adds one model call's reported tokens to the session's totals. */
    readonly addUsage: (
      session: string,
      usage: TokenUsage,
    ) => Effect.Effect<void, AgentHistoryError>;
    /** Forgets a session and its log. */
    readonly delete: (session: string) => Effect.Effect<void, AgentHistoryError>;
    /**
     * Removes every session no saved conversation refers to: ones whose chat
     * was deleted or never saved, and ones a failed end left behind. Run it
     * before turns start, because a new session is saved with its chat later.
     */
    readonly prune: Effect.Effect<void, AgentHistoryError>;
  }
>()('@wisp/server/turns/AgentHistory') {}

const make = Effect.gen(function* () {
  const { db } = yield* SqlDatabase;
  const { version: wispVersion } = yield* AppVersion;

  /** Runs `work` in a write transaction, failing as `operation`. */
  const write = <A, E>(operation: AgentHistoryError['operation'], work: Effect.Effect<A, E>) =>
    db.$client
      .withTransaction(work)
      .pipe(Effect.mapError((cause) => new AgentHistoryError({ operation, cause })));

  /** The position after the session's last log entry. */
  const next = (tx: SqlOrm, session: string) =>
    tx
      .select({ seq: max(agentEntries.seq) })
      .from(agentEntries)
      .where(eq(agentEntries.sessionId, session))
      .get()
      .pipe(
        Effect.map((last) => (last?.seq === null || last?.seq === undefined ? 0 : last.seq + 1)),
      );

  const begin = Effect.fn('AgentHistory.begin')(function* (session: string, start: SessionStart) {
    yield* write(
      'begin',
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* db
          .insert(agentSessions)
          .values({
            id: session,
            chatId: start.chatId,
            model: start.model,
            format: AGENT_MESSAGE_FORMAT,
            wispVersion,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: agentSessions.id,
            set: { model: start.model, updatedAt: now },
          });
      }),
    );
  });

  const load = Effect.fn('AgentHistory.load')(
    function* (session: string) {
      const latest = yield* db
        .select({ data: agentEntries.data })
        .from(agentEntries)
        .where(and(eq(agentEntries.sessionId, session), eq(agentEntries.type, 'compaction')))
        .orderBy(desc(agentEntries.seq))
        .limit(1)
        .get();
      const compaction = latest ? yield* decodeCompaction(latest.data) : undefined;
      const found = yield* db
        .select({ seq: agentEntries.seq, data: agentEntries.data, model: agentEntries.model })
        .from(agentEntries)
        .where(
          and(
            eq(agentEntries.sessionId, session),
            ne(agentEntries.type, 'compaction'),
            gte(agentEntries.seq, compaction?.keptFrom ?? 0),
          ),
        )
        .orderBy(asc(agentEntries.seq));
      const rows = yield* Effect.forEach(found, (row) =>
        Effect.map(decodeData(row.data), (data): StoredRow => ({
          seq: row.seq,
          model: row.model,
          data,
        })),
      );
      return compaction?.summary === undefined ? { rows } : { summary: compaction.summary, rows };
    },
    Effect.mapError((cause) => new AgentHistoryError({ operation: 'load', cause })),
  );

  const append = Effect.fn('AgentHistory.append')(function* (
    session: string,
    entries: readonly Entry[],
    model: string,
  ) {
    if (!entries.length) return;
    yield* write(
      'append',
      Effect.gen(function* () {
        const from = yield* next(db, session);
        const createdAt = yield* Clock.currentTimeMillis;
        yield* db.insert(agentEntries).values(
          entries.map((entry, index) => ({
            sessionId: session,
            seq: from + index,
            id: uuidv7({ msecs: createdAt }),
            type: entry.type,
            model,
            createdAt,
            data: JSON.stringify(entry),
          })),
        );
      }),
    );
  });

  const addUsage = Effect.fn('AgentHistory.addUsage')(function* (
    session: string,
    usage: TokenUsage,
  ) {
    yield* write(
      'addUsage',
      db
        .update(agentSessions)
        .set({
          tokensInput: sql`${agentSessions.tokensInput} + ${usage.inputTokens}`,
          tokensOutput: sql`${agentSessions.tokensOutput} + ${usage.outputTokens}`,
          tokensReasoning: sql`${agentSessions.tokensReasoning} + ${usage.reasoningTokens ?? 0}`,
          tokensCacheRead: sql`${agentSessions.tokensCacheRead} + ${usage.cacheReadTokens ?? 0}`,
          tokensCacheWrite: sql`${agentSessions.tokensCacheWrite} + ${usage.cacheWriteTokens ?? 0}`,
        })
        .where(eq(agentSessions.id, session)),
    );
  });

  const remove = Effect.fn('AgentHistory.delete')(function* (session: string) {
    yield* write('delete', db.delete(agentSessions).where(eq(agentSessions.id, session)));
  });

  const prune = write(
    'prune',
    db
      .delete(agentSessions)
      .where(
        notInArray(
          agentSessions.id,
          db
            .select({ session: chatInstanceState.agentSession })
            .from(chatInstanceState)
            .where(isNotNull(chatInstanceState.agentSession)),
        ),
      ),
  ).pipe(Effect.asVoid, Effect.withSpan('AgentHistory.prune'));

  return AgentHistory.of({ begin, load, append, addUsage, delete: remove, prune });
});

/** The agent history on the application database, stamped with this Wisp's version. */
export const layer = Layer.effect(AgentHistory, make);

/** Fails as the agent's `HistoryStore` does: with a `HistoryError` naming the operation. */
const asHistoryError = (operation: HistoryError['operation']) =>
  Effect.mapError((cause: AgentHistoryError) => new HistoryError({ operation, cause }));

/** The agent's `HistoryStore`, kept in this history. */
export const historyStoreLayer = Layer.effect(
  HistoryStore,
  Effect.gen(function* () {
    const history = yield* AgentHistory;
    return HistoryStore.of({
      begin: (session, start) => history.begin(session, start).pipe(asHistoryError('begin')),
      load: (session) => history.load(session).pipe(asHistoryError('load')),
      append: (session, entries, model) =>
        history.append(session, entries, model).pipe(asHistoryError('append')),
      addUsage: (session, usage) =>
        history.addUsage(session, usage).pipe(asHistoryError('addUsage')),
      delete: (session) => history.delete(session).pipe(asHistoryError('delete')),
    });
  }),
);
