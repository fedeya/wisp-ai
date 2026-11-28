import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { inspect } from 'node:util';
import { version } from 'uuid';
import { HistoryError, HistoryStore } from '@wisp/agent/session-history';
import type { Entry } from '@wisp/agent/session-message';
import { agentEntries, agentSessions } from '@wisp/db/schema';
import { SqlDatabase } from '@wisp/db/sql-database';
import { AGENT_MESSAGE_FORMAT, AgentHistory, AgentHistoryError, historyStoreLayer } from '#/turns';
import { ChatRepository } from '../../src/chat/repo.ts';
import { newChat } from '../../src/chat/chat-lifecycle.ts';
import { temporaryDatabase, withStorage } from '../storage-fixture.ts';

const user = (text: string): Entry => ({ type: 'user', content: [{ type: 'text', text }] });
const answer = (text: string): Entry => ({
  type: 'assistant',
  content: [{ type: 'text', text }],
  time: { created: 0 },
});
const compaction = (keptFrom: number, summary?: string): Entry =>
  summary === undefined
    ? { type: 'compaction', keptFrom }
    : { type: 'compaction', keptFrom, summary };

const sessionRow = (id: string) =>
  Effect.flatMap(SqlDatabase, ({ db }) =>
    db.select().from(agentSessions).where(eq(agentSessions.id, id)).get(),
  );
const entries = Effect.flatMap(SqlDatabase, ({ db }) =>
  db.select().from(agentEntries).orderBy(agentEntries.seq),
);
const count = (type: 'messages' | 'compactions') =>
  Effect.map(
    entries,
    (rows) => rows.filter((row) => (row.type === 'compaction') === (type === 'compactions')).length,
  );

/** The agent's `HistoryStore` over `history`. */
const storeOver = (history: AgentHistory['Service']) =>
  historyStoreLayer.pipe(Layer.provide(Layer.succeed(AgentHistory, history)));

/** Runs `work` on the history of a new database whose clock starts at 1000 ms. */
const withHistory = <A, E, R>(
  work: (history: AgentHistory['Service'], file: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const file = yield* temporaryDatabase;
    yield* TestClock.setTime(1000);
    return yield* withStorage(
      file,
      Effect.flatMap(AgentHistory, (history) => work(history, file)),
    );
  });

layer(NodeServices.layer)('AgentHistory', (it) => {
  it.effect('agent history appends entries as JSON with their model and never replaces one', () =>
    withHistory((history, file) =>
      Effect.gen(function* () {
        yield* history.begin('s', { chatId: 'chat', model: 'gpt' });
        const step: Entry = {
          type: 'assistant',
          content: [
            {
              type: 'tool',
              id: 'c',
              name: 't',
              state: { status: 'completed', input: {}, output: { type: 'json', value: 1 } },
            },
          ],
          finish: 'tool-calls',
          time: { created: 1, completed: 2 },
        };
        yield* history.append(
          's',
          [{ type: 'synthetic', kind: 'memory', text: 'Mage' }, user('Q')],
          'gpt',
        );
        yield* history.append('s', [step], 'gpt');
        yield* history.append('s', [answer('Answer')], 'claude');
        const loaded = yield* withStorage(
          file,
          Effect.flatMap(AgentHistory, (reopened) => reopened.load('s')),
        );
        expect(loaded).toEqual({
          rows: [
            { seq: 0, model: 'gpt', data: { type: 'synthetic', kind: 'memory', text: 'Mage' } },
            { seq: 1, model: 'gpt', data: user('Q') },
            { seq: 2, model: 'gpt', data: step },
            { seq: 3, model: 'claude', data: answer('Answer') },
          ],
        });
        const rows = yield* entries;
        expect(rows.map((row) => row.type)).toEqual([
          'synthetic',
          'user',
          'assistant',
          'assistant',
        ]);
        // Every entry has its own UUID v7, stamped with its creation time.
        for (const row of rows) {
          expect(version(row.id)).toBe(7);
          expect(Number.parseInt(row.id.replaceAll('-', '').slice(0, 12), 16)).toBe(row.createdAt);
        }
        expect(new Set(rows.map((row) => row.id)).size).toBe(4);
      }),
    ),
  );

  it.effect('the table rejects an entry whose type does not match its data', () =>
    withHistory((history) =>
      Effect.gen(function* () {
        yield* history.begin('s', { chatId: 'chat', model: 'gpt' });
        const { db } = yield* SqlDatabase;
        const rejected = yield* db
          .insert(agentEntries)
          .values({
            sessionId: 's',
            seq: 0,
            id: 'x',
            type: 'user',
            model: 'gpt',
            createdAt: 0,
            data: JSON.stringify(answer('A')),
          })
          .pipe(Effect.flip);
        expect(inspect(rejected, { depth: 10 })).toMatch(
          /CHECK constraint failed: agent_entry_data_type/,
        );
      }),
    ),
  );

  it.effect(
    'compaction is a log entry with a summary and where reading starts; nothing is deleted',
    () =>
      withHistory((history) =>
        Effect.gen(function* () {
          yield* history.begin('s', { chatId: 'chat', model: 'gpt' });
          const turns = Array.from({ length: 6 }, (_, index) =>
            index % 2 ? answer('Message ' + index) : user('Message ' + index),
          );
          yield* history.append('s', turns, 'gpt');
          yield* history.append('s', [compaction(2, 'First summary')], 'gpt');
          yield* history.append('s', [compaction(4)], 'gpt');
          // The latest compaction wins; one without a summary just starts reading later.
          expect(yield* history.load('s')).toEqual({
            rows: turns.slice(4).map((data, index) => ({ seq: 4 + index, model: 'gpt', data })),
          });
          // The next turn logs after the compactions; reading skips them.
          yield* history.append('s', [user('Next')], 'gpt');
          yield* history.append('s', [compaction(8, 'Latest summary')], 'claude');
          const loaded = yield* history.load('s');
          expect(loaded.summary).toBe('Latest summary');
          expect(loaded.rows.map((row) => row.seq)).toEqual([8]);
          expect((yield* entries).map((row) => [row.seq, row.type])).toEqual([
            ...turns.map((turn, index) => [index, turn.type]),
            [6, 'compaction'],
            [7, 'compaction'],
            [8, 'user'],
            [9, 'compaction'],
          ]);
        }),
      ),
  );

  it.effect('a session records its chat, latest model, format, version and token totals', () =>
    withHistory((history) =>
      Effect.gen(function* () {
        yield* history.begin('s', { chatId: 'chat', model: 'connection:abc:claude' });
        yield* TestClock.adjust('2 seconds');
        // The chat keeps its session when its model changes; the session records the latest one.
        yield* history.begin('s', { chatId: 'chat', model: 'gpt' });
        yield* history.addUsage('s', { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60 });
        yield* history.addUsage('s', {
          inputTokens: 50,
          outputTokens: 10,
          reasoningTokens: 7,
          cacheWriteTokens: 30,
        });
        expect(AGENT_MESSAGE_FORMAT).toBe('wisp-1');
        expect(yield* sessionRow('s')).toMatchObject({
          chatId: 'chat',
          model: 'gpt',
          format: AGENT_MESSAGE_FORMAT,
          wispVersion: '9.9.9',
          createdAt: 1000,
          updatedAt: 3000,
          tokensInput: 150,
          tokensOutput: 30,
          tokensReasoning: 7,
          tokensCacheRead: 60,
          tokensCacheWrite: 30,
        });
      }),
    ),
  );

  it.effect(
    'ending a session or deleting its chat removes its history; prune drops the unreferenced',
    () =>
      withHistory((history) =>
        Effect.gen(function* () {
          for (const [session, chatId] of [
            ['kept', 'chat'],
            ['ended', 'chat'],
            ['deleted', 'gone'],
            ['orphan', 'never-saved'],
          ] as const) {
            yield* history.begin(session, { chatId, model: 'm' });
            yield* history.append(session, [user(session), compaction(0, 'S')], 'm');
          }
          yield* history.delete('ended');
          expect((yield* history.load('ended')).rows).toEqual([]);
          expect(yield* count('messages')).toBe(3);
          expect(yield* count('compactions')).toBe(3);

          const chats = yield* ChatRepository;
          yield* chats.load;
          const gone = { ...newChat('gone', 'game'), agentSession: 'deleted', title: 'Gone' };
          const kept = { ...newChat('chat', 'game'), agentSession: 'kept', title: 'Kept' };
          yield* chats.save([kept, gone]);
          yield* chats.save([{ ...kept }]);
          expect(yield* sessionRow('deleted')).toBeUndefined();

          yield* history.prune;
          expect((yield* history.load('kept')).rows).toHaveLength(1);
          expect(yield* sessionRow('orphan')).toBeUndefined();
          expect(yield* count('messages')).toBe(1);
          expect(yield* count('compactions')).toBe(1);
        }),
      ),
  );

  it.effect('a compaction logged during a turn keeps its place when the turn ends', () =>
    withHistory((history) =>
      Effect.gen(function* () {
        yield* history.begin('s', { chatId: 'chat', model: 'gpt' });
        yield* history.append('s', [user('Question')], 'gpt');
        yield* history.append('s', [compaction(0, 'Summary')], 'gpt');
        yield* history.append('s', [answer('Answer')], 'gpt');
        expect((yield* entries).map((row) => [row.seq, row.type])).toEqual([
          [0, 'user'],
          [1, 'compaction'],
          [2, 'assistant'],
        ]);
        const loaded = yield* history.load('s');
        expect(loaded.summary).toBe('Summary');
        expect(loaded.rows.map((row) => row.seq)).toEqual([0, 2]);
      }),
    ),
  );

  it.effect("the agent's history store reads and writes this history", () =>
    withHistory((history) =>
      Effect.gen(function* () {
        const store = yield* HistoryStore;
        yield* store.begin('s', { chatId: 'chat', model: 'gpt' });
        yield* store.append('s', [user('Question')], 'gpt');
        expect(yield* history.load('s')).toEqual({
          rows: [{ seq: 0, model: 'gpt', data: user('Question') }],
        });
        expect(yield* store.load('s')).toEqual(yield* history.load('s'));
      }).pipe(Effect.provide(storeOver(history))),
    ),
  );

  it.effect('a failed write reaches the agent as a HistoryError naming the operation', () =>
    withHistory((history) =>
      Effect.gen(function* () {
        const store = yield* HistoryStore;
        // No session `missing` was begun, so its entries have nothing to belong to.
        const error = yield* Effect.flip(store.append('missing', [user('Question')], 'gpt'));
        expect(error).toBeInstanceOf(HistoryError);
        expect(error.operation).toBe('append');
        expect(error.cause).toBeInstanceOf(AgentHistoryError);
      }).pipe(Effect.provide(storeOver(history))),
    ),
  );
});
