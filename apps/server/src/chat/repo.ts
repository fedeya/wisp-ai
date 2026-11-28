// @effect-migrated allow=effectPromises: @wisp/db's writeMigrationBackup is a Promise until its file helpers move to FileSystem
import path from 'node:path';
import { and, count, eq, sql } from 'drizzle-orm';
import {
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schema,
  Semaphore,
  SynchronizedRef,
} from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { SqlClient } from 'effect/sql';
import { SqlDatabase } from '@wisp/db/sql-database';
import { writeMigrationBackup } from '@wisp/db/private-file';
import {
  agentSessions,
  chatInstanceState,
  chats as chatTable,
  messages as messageTable,
  metadata,
} from '@wisp/db/schema';
import { chatSchema, type Chat, type Message } from './chat.ts';
import { cancelRunningCalls } from './chat-lifecycle.ts';
import { isEmptyDraft } from './sessions.ts';
import { errorMessage } from '../errors.ts';

type ChatRow = typeof chatTable.$inferSelect;
type MessageRow = typeof messageTable.$inferSelect;
type InstanceRow = typeof chatInstanceState.$inferSelect;

/** A chat as its rows: the shared history and this instance's private state. */
interface StoredChat {
  row: ChatRow;
  messages: MessageRow[];
  state?: InstanceRow;
}

/** The storage ID each message object was saved under, so edits keep it. */
type MessageIdentities = WeakMap<Message, { chatId: string; id: string }>;

/** The conversations could not be read; nothing was changed. */
export class ChatLoadFailed extends Schema.TaggedError<ChatLoadFailed>()('ChatLoadFailed', {
  cause: Schema.Defect(),
}) {
  override get message() {
    return 'Cannot load conversations; the original history was preserved.';
  }
}

/** The chats could not be saved: another process changed them, or the write failed. */
export class ChatSaveFailed extends Schema.TaggedError<ChatSaveFailed>()('ChatSaveFailed', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Saved or legacy conversations that cannot be loaded as they are. */
class ChatHistoryInvalid extends Schema.TaggedError<ChatHistoryInvalid>()('ChatHistoryInvalid', {
  message: Schema.String,
}) {}

/** The repository was used out of order: loaded twice, or saved before it loaded. */
export class ChatStoreMisuse extends Schema.TaggedError<ChatStoreMisuse>()('ChatStoreMisuse', {
  message: Schema.String,
}) {}

/**
 * This installation's identity for its private chat state (agent sessions,
 * unread marks), derived from its runtime folder.
 */
export function conversationInstanceId(runtime: string) {
  const resolved = path.resolve(runtime);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface ChatRepositoryOptions {
  /** Defaults to the identity of the database's folder. */
  readonly instanceId?: string;
  /** An imported installation's identity, whose private state this one takes over. */
  readonly inheritInstanceId?: string;
  /** Defaults to `chats.json` next to the database. */
  readonly legacyFile?: string;
}

/** The visible conversations, saved in the application database. */
export class ChatRepository extends Context.Service<
  ChatRepository,
  {
    readonly instanceId: string;
    /**
     * Reads the conversations once, after importing `chats.json` if the
     * database has none yet, as a bridge restores them: a turn that was
     * running is interrupted. Saving needs it to have succeeded.
     */
    readonly load: Effect.Effect<Chat[], ChatLoadFailed | ChatStoreMisuse>;
    /** Saves the chats now, after the saves already queued, and drops a scheduled save. */
    readonly save: (
      chats: readonly Chat[],
    ) => Effect.Effect<void, ChatSaveFailed | ChatStoreMisuse>;
    /**
     * Saves the chats `snapshot` reads a second from now, unless a save is
     * already scheduled. A failed save is logged.
     */
    readonly schedule: (snapshot: Effect.Effect<readonly Chat[]>) => Effect.Effect<void>;
  }
>()('@wisp/server/chat/ChatRepository') {}

const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));

/** Whether every column of `a` holds the same value in `b`. */
const sameRow = <T extends Record<string, unknown>>(a: T, b: T) => {
  const other = new Map(Object.entries(b));
  return Object.entries(a).every(([key, value]) => value === other.get(key));
};

/** Every chat in a parsed `chats.json` or read from rows satisfies the chat schema. */
const isChat = (value: unknown): value is Chat => chatSchema.safeParse(value).success;

// The tables' checks keep these columns JSON objects or JSON values.
const decodeObject = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeLegacy = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

/** Like Node's `readFile(file, 'utf8')`: a byte order mark stays in the text. */
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

const conflict = (message: string) => new ChatSaveFailed({ message });
const changedElsewhere = 'Conversation changed in another process. Restart Wisp before saving.';

const make = Effect.fnUntraced(function* (options: ChatRepositoryOptions) {
  const { db, file } = yield* SqlDatabase;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const scope = yield* Effect.scope;
  const legacyFile = options.legacyFile ?? path.join(path.dirname(file), 'chats.json');
  const instanceId = options.instanceId ?? conversationInstanceId(path.dirname(file));
  if (!instanceId) {
    return yield* new ChatStoreMisuse({ message: 'Choose a conversation instance identity.' });
  }
  const identities: MessageIdentities = new WeakMap();
  const saved = yield* Ref.make(new Map<string, StoredChat>());
  const opened = yield* Ref.make(false);
  const writable = yield* Ref.make(false);
  const saves = yield* Semaphore.make(1);
  /** The scheduled save, while it waits. */
  const timer = yield* SynchronizedRef.make(Option.none<Fiber.Fiber<void>>());

  const encodeChat = Effect.fnUntraced(function* (
    chat: Chat,
    position: number,
    previous: StoredChat | undefined,
  ) {
    const {
      id,
      title,
      status,
      characterKey,
      lastUsedAt,
      lastActivityAt,
      messages: entries,
      owner,
      agentSession,
      unread,
      modelSettings,
      modelRequestId,
      modelError,
      usage,
      lastUIResult,
      ...extras
    } = chat;
    const old = previous?.messages ?? [];
    const rows = entries.map((message, index) => {
      const { id: sourceId, role, text, ...rest } = message;
      return {
        chatId: id,
        position: index,
        sourceId: sourceId ?? null,
        role,
        text,
        extras: JSON.stringify(rest),
      };
    });
    const assigned = new Map<number, string>();
    const used = new Set<string>();
    const assign = (index: number, storageId: string) => {
      assigned.set(index, storageId);
      used.add(storageId);
    };
    // Runtime object identity survives edits and array reordering.
    entries.forEach((message, index) => {
      const known = identities.get(message);
      if (known?.chatId === id && !used.has(known.id)) {
        assign(index, known.id);
      }
    });
    // Preserve IDs when callers reconstruct message objects, too. Source IDs may
    // be missing or duplicated in old histories, so they are not primary keys.
    rows.forEach((row, index) => {
      if (assigned.has(index) || row.sourceId === null) {
        return;
      }
      const matches = old.filter((m) => m.sourceId === row.sourceId);
      const [match] = matches;
      if (
        match &&
        matches.length === 1 &&
        rows.filter((m) => m.sourceId === row.sourceId).length === 1 &&
        !used.has(match.id)
      ) {
        assign(index, match.id);
      }
    });
    rows.forEach((row, index) => {
      if (assigned.has(index)) {
        return;
      }
      const match = old.find(
        (m) =>
          !used.has(m.id) &&
          m.sourceId === row.sourceId &&
          m.role === row.role &&
          m.text === row.text &&
          m.extras === row.extras,
      );
      if (match) {
        assign(index, match.id);
      }
    });
    const messages: MessageRow[] = [];
    for (const [index, row] of rows.entries()) {
      let storageId = assigned.get(index);
      if (!storageId) {
        const candidate = old[index];
        storageId =
          candidate &&
          !used.has(candidate.id) &&
          candidate.sourceId === row.sourceId &&
          candidate.role === row.role
            ? candidate.id
            : yield* random.uuidV4();
        used.add(storageId);
      }
      // `rows` is mapped from `entries`, so the entry at this index always exists.
      const entry = entries[index];
      if (entry) {
        identities.set(entry, { chatId: id, id: storageId });
      }
      messages.push({ ...row, id: storageId });
    }
    const stored: StoredChat = {
      row: {
        id,
        sortIndex: position,
        title,
        status,
        characterKey: characterKey ?? null,
        lastUsedAt: lastUsedAt ?? null,
        lastActivityAt: lastActivityAt ?? null,
        revision: previous?.row.revision ?? 0,
        extras: JSON.stringify(extras),
      },
      state: {
        instanceId,
        chatId: id,
        revision: previous?.state?.revision ?? 0,
        historyRevision: previous?.row.revision ?? 0,
        owner,
        agentSession: agentSession ?? null,
        eveId: null,
        unread: unread ?? null,
        modelSettings: json(modelSettings),
        modelRequestId: modelRequestId ?? null,
        modelError: modelError ?? null,
        usage: json(usage),
        lastUIResult: json(lastUIResult),
      },
      messages,
    };
    return stored;
  });

  /** A chat as its rows describe it, checked against the chat schema as before. */
  const decodeChat = Effect.fnUntraced(function* (record: StoredChat) {
    const { row, state } = record;
    const messages: Record<string, unknown>[] = [];
    for (const message of record.messages) {
      const value: Record<string, unknown> = {
        ...(yield* decodeObject(message.extras)),
        role: message.role,
        text: message.text,
      };
      if (message.sourceId !== null) {
        value.id = message.sourceId;
      }
      messages.push(value);
    }
    const chat: Record<string, unknown> = {
      ...(yield* decodeObject(row.extras)),
      id: row.id,
      title: row.title,
      status: row.status,
      owner: state?.owner ?? '',
      messages,
    };
    if (row.characterKey !== null) {
      chat.characterKey = row.characterKey;
    }
    if (row.lastUsedAt !== null) {
      chat.lastUsedAt = row.lastUsedAt;
    }
    if (row.lastActivityAt !== null) {
      chat.lastActivityAt = row.lastActivityAt;
    }
    if (state) {
      if (state.agentSession !== null && state.historyRevision === row.revision) {
        chat.agentSession = state.agentSession;
      }
      if (state.unread !== null) {
        chat.unread = state.unread;
      }
      if (state.modelSettings !== null) {
        chat.modelSettings = yield* decodeJson(state.modelSettings);
      }
      if (state.modelRequestId !== null) {
        chat.modelRequestId = state.modelRequestId;
      }
      if (state.modelError !== null) {
        chat.modelError = state.modelError;
      }
      if (state.usage !== null) {
        chat.usage = yield* decodeJson(state.usage);
      }
      if (state.lastUIResult !== null) {
        chat.lastUIResult = yield* decodeJson(state.lastUIResult);
      }
    }
    if (!isChat(chat)) {
      return yield* new ChatHistoryInvalid({
        message: 'A saved conversation does not match the chat schema.',
      });
    }
    chat.messages.forEach((message, index) => {
      const storage = record.messages[index];
      if (storage) {
        identities.set(message, { chatId: row.id, id: storage.id });
      }
    });
    return chat;
  });

  const insertChat = Effect.fnUntraced(function* (chat: StoredChat) {
    yield* db.insert(chatTable).values(chat.row);
    for (const message of chat.messages) {
      yield* db.insert(messageTable).values(message);
    }
    if (chat.state) {
      yield* db.insert(chatInstanceState).values(chat.state);
    }
  });

  const isInitialized = db
    .select({ value: metadata.value })
    .from(metadata)
    .where(eq(metadata.key, 'initialized'))
    .get()
    .pipe(Effect.map(Boolean));
  const countRows = (table: typeof chatTable | typeof messageTable) =>
    db
      .select({ count: count() })
      .from(table)
      .get()
      .pipe(Effect.map((result) => Number(result?.count ?? 0)));

  const importLegacy = Effect.gen(function* () {
    if (yield* isInitialized) {
      return;
    }
    const original = yield* fs.readFile(legacyFile).pipe(
      Effect.map(Option.some),
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeedNone),
    );
    const parsed = Option.isSome(original) ? yield* decodeLegacy(utf8.decode(original.value)) : [];
    if (!parsed.every(isChat)) {
      return yield* new ChatHistoryInvalid({
        message: 'Legacy history does not match the chat schema.',
      });
    }
    const chats: readonly Chat[] = parsed;
    if (new Set(chats.map((chat) => chat.id)).size !== chats.length) {
      return yield* new ChatHistoryInvalid({
        message: 'Duplicate conversation IDs in legacy history.',
      });
    }
    const sha256 = Option.isSome(original)
      ? Option.some(yield* digest.digestHex(Digest.sha256, original.value))
      : Option.none<string>();
    if (Option.isSome(original) && Option.isSome(sha256)) {
      const backup = path.join(path.dirname(legacyFile), `chats.pre-sqlite-${sha256.value}.json`);
      const contents = Buffer.from(original.value);
      yield* Effect.tryPromise({
        try: () => writeMigrationBackup(backup, contents),
        catch: (cause) => new ChatHistoryInvalid({ message: errorMessage(cause) }),
      });
    }
    const rows = yield* Effect.forEach(chats, (chat, index) => encodeChat(chat, index, undefined));
    yield* db.$client.withTransaction(
      Effect.gen(function* () {
        if (yield* isInitialized) {
          return;
        }
        if ((yield* countRows(chatTable)) !== 0) {
          return yield* new ChatHistoryInvalid({
            message: 'Uninitialized conversation database already contains data.',
          });
        }
        for (const row of rows) {
          yield* insertChat(row);
        }
        if (
          (yield* countRows(messageTable)) !==
          chats.reduce((sum, chat) => sum + chat.messages.length, 0)
        ) {
          return yield* new ChatHistoryInvalid({
            message: 'Imported conversation message count does not match.',
          });
        }
        if (Option.isSome(sha256)) {
          yield* db.insert(metadata).values({ key: 'legacy_sha256', value: sha256.value });
        }
        yield* db.insert(metadata).values({ key: 'initialized', value: '1' });
      }),
    );
  });

  // The content and the optimistic revisions must describe one WAL snapshot,
  // even when another connection commits between these SELECT statements. A
  // deferred transaction reads one without taking the write lock.
  const readChats = db.$client
    .withTransaction(
      Effect.gen(function* () {
        const messages = new Map<string, MessageRow[]>();
        for (const row of yield* db
          .select()
          .from(messageTable)
          .orderBy(messageTable.chatId, messageTable.position)) {
          const values = messages.get(row.chatId) ?? [];
          if (row.position !== values.length) {
            return yield* new ChatHistoryInvalid({
              message: 'Conversation messages are not contiguous.',
            });
          }
          values.push(row);
          messages.set(row.chatId, values);
        }
        const states = new Map(
          (yield* db
            .select()
            .from(chatInstanceState)
            .where(eq(chatInstanceState.instanceId, instanceId))).map((row) => [row.chatId, row]),
        );
        const records = new Map<string, StoredChat>();
        const chats: Chat[] = [];
        for (const row of yield* db
          .select()
          .from(chatTable)
          .orderBy(chatTable.sortIndex, chatTable.id)) {
          const state = states.get(row.id);
          const record: StoredChat = {
            row,
            messages: messages.get(row.id) ?? [],
            ...(state ? { state } : {}),
          };
          chats.push(yield* decodeChat(record));
          records.set(row.id, record);
        }
        yield* Ref.set(saved, records);
        return chats;
      }),
    )
    .pipe(Effect.provideService(SqlClient.BeginTransaction, 'BEGIN DEFERRED'));

  const open = Effect.gen(function* () {
    // Installation imports explicitly inherit private state in the copy.
    // An ordinary instance never reads another instance's engine session.
    const inheritInstanceId = options.inheritInstanceId;
    yield* db.$client.withTransaction(
      Effect.gen(function* () {
        if (!inheritInstanceId) {
          return;
        }
        for (const row of yield* db
          .select()
          .from(chatInstanceState)
          .where(eq(chatInstanceState.instanceId, inheritInstanceId))) {
          yield* db
            .insert(chatInstanceState)
            .values({ ...row, instanceId })
            .onConflictDoNothing();
        }
      }),
    );
    yield* importLegacy;
    const chats = yield* readChats;
    yield* Ref.set(writable, true);
    const records = yield* Ref.get(saved);
    return chats
      .filter((chat) => !isEmptyDraft(chat))
      .map((chat) => {
        const restored: Chat = {
          ...chat,
          messages: chat.messages.map((message) =>
            message.streaming &&
            (message.rawReply !== undefined || message.replyFormat === 'text') &&
            records.get(chat.id)?.state
              ? { ...message, streaming: false }
              : message,
          ),
          lastActivityAt: chat.lastActivityAt ?? chat.lastUsedAt ?? 0,
          status:
            chat.status === 'working' && records.get(chat.id)?.state ? 'interrupted' : chat.status,
          usage: chat.usage ? { ...chat.usage, compacting: false } : undefined,
        };
        // The turn died with the previous bridge, and so did its calls.
        if (restored.status === 'interrupted') {
          cancelRunningCalls(restored);
        }
        return restored;
      });
  });

  const load = Effect.gen(function* () {
    if (yield* Ref.getAndSet(opened, true)) {
      return yield* new ChatStoreMisuse({ message: 'Conversation store is already open.' });
    }
    return yield* open.pipe(
      Effect.mapError((cause) => new ChatLoadFailed({ cause })),
      Effect.tapError(() => Effect.andThen(Ref.set(saved, new Map()), Ref.set(opened, false))),
    );
  }).pipe(Effect.withSpan('ChatRepository.load'));

  /** Writes a captured snapshot: only the chats, messages and states that changed. */
  const write = Effect.fnUntraced(function* (snapshot: StoredChat[]) {
    const before = yield* Ref.get(saved);
    const next = new Map(snapshot.map((chat) => [chat.row.id, chat]));
    // Revisions are assigned when the queued snapshot is committed, not when
    // it is captured: earlier saves may still be queued for this same chat.
    const changed = snapshot
      .map((chat) => {
        const old = before.get(chat.row.id);
        chat.row.revision = old?.row.revision ?? 0;
        if (chat.state) {
          chat.state.revision = old?.state?.revision ?? 0;
          chat.state.historyRevision = chat.row.revision;
        }
        const history =
          !old ||
          !sameRow(chat.row, old.row) ||
          chat.messages.length !== old.messages.length ||
          chat.messages.some((m, i) => {
            const previous = old.messages[i];
            return !previous || !sameRow(m, previous);
          });
        const state = !old?.state || !chat.state || !sameRow(chat.state, old.state);
        return { chat, old, history, state };
      })
      .filter(({ history, state }) => history || state);
    const deleted = [...before.values()].filter((chat) => !next.has(chat.row.id));
    if (!changed.length && !deleted.length) {
      return;
    }
    yield* db.$client.withTransaction(
      Effect.gen(function* () {
        for (const chat of deleted) {
          const result = yield* db
            .delete(chatTable)
            .where(and(eq(chatTable.id, chat.row.id), eq(chatTable.revision, chat.row.revision)));
          if (Number(result.changes) !== 1) {
            return yield* conflict(changedElsewhere);
          }
          // Sessions have no foreign key to their chat (they start before it is saved).
          yield* db.delete(agentSessions).where(eq(agentSessions.chatId, chat.row.id));
        }
        for (const { chat, old, history } of changed) {
          if (!old) {
            yield* insertChat(chat);
            continue;
          }
          if (history) {
            chat.row.revision++;
            const result = yield* db
              .update(chatTable)
              .set(chat.row)
              .where(and(eq(chatTable.id, chat.row.id), eq(chatTable.revision, old.row.revision)));
            if (Number(result.changes) !== 1) {
              return yield* conflict(changedElsewhere);
            }
            yield* saveMessages(chat, old);
          } else {
            const current = yield* db
              .select({ revision: chatTable.revision })
              .from(chatTable)
              .where(eq(chatTable.id, chat.row.id))
              .get();
            if (current?.revision !== old.row.revision) {
              return yield* conflict(changedElsewhere);
            }
          }
          if (chat.state) {
            chat.state.historyRevision = chat.row.revision;
            if (old.state) {
              chat.state.revision++;
              const result = yield* db
                .update(chatInstanceState)
                .set(chat.state)
                .where(
                  and(
                    eq(chatInstanceState.chatId, chat.row.id),
                    eq(chatInstanceState.instanceId, instanceId),
                    eq(chatInstanceState.revision, old.state.revision),
                  ),
                );
              if (Number(result.changes) !== 1) {
                return yield* conflict(
                  'Conversation session changed in another process. Restart Wisp before saving.',
                );
              }
            } else {
              yield* db.insert(chatInstanceState).values(chat.state);
            }
          }
        }
      }),
    );
    yield* Ref.set(saved, next);
  });

  const saveMessages = Effect.fnUntraced(function* (chat: StoredChat, old: StoredChat) {
    const retained = new Set(chat.messages.map((m) => m.id));
    for (const message of old.messages) {
      if (!retained.has(message.id)) {
        yield* db.delete(messageTable).where(eq(messageTable.id, message.id));
      }
    }
    const previous = new Map(old.messages.map((m) => [m.id, m]));
    const moved = chat.messages.some((message) => {
      const before = previous.get(message.id);
      return before !== undefined && before.position !== message.position;
    });
    if (moved) {
      yield* db
        .update(messageTable)
        .set({
          position: sql`${messageTable.position} + ${Math.max(old.messages.length, chat.messages.length) + 1}`,
        })
        .where(eq(messageTable.chatId, chat.row.id));
    }
    for (const message of chat.messages) {
      const before = previous.get(message.id);
      if (!before) {
        yield* db.insert(messageTable).values(message);
      } else if (moved || !sameRow(message, before)) {
        yield* db
          .update(messageTable)
          .set(message)
          .where(and(eq(messageTable.id, message.id), eq(messageTable.chatId, chat.row.id)));
      }
    }
  });

  /** Drops the scheduled save, if one is waiting; a save already running finishes. */
  const cancelScheduled = SynchronizedRef.getAndSet(timer, Option.none()).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: Fiber.interrupt })),
  );

  const save = Effect.fn('ChatRepository.save')(function* (chats: readonly Chat[]) {
    if (!(yield* Ref.get(writable))) {
      return yield* new ChatStoreMisuse({
        message: 'Load conversations successfully before saving them.',
      });
    }
    yield* cancelScheduled;
    const records = yield* Ref.get(saved);
    const snapshot = yield* Effect.forEach(
      chats.filter((chat) => !isEmptyDraft(chat)),
      (chat, index) => encodeChat(chat, index, records.get(chat.id)),
    );
    if (new Set(snapshot.map((chat) => chat.row.id)).size !== snapshot.length) {
      return yield* new ChatSaveFailed({ message: 'Duplicate conversation IDs cannot be saved.' });
    }
    // Saves run one at a time, in the order they were asked for, and a save
    // that started finishes even when the repository closes.
    yield* saves.withPermit(write(snapshot)).pipe(
      Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], (cause) =>
        Effect.fail(new ChatSaveFailed({ message: errorMessage(cause), cause })),
      ),
      Effect.uninterruptible,
    );
  });

  const logSaveFailure = (error: unknown) =>
    Effect.logError('Conversation save failed').pipe(
      Effect.annotateLogs({ event: 'chat.save_failed', error: errorMessage(error) }),
    );

  const schedule = Effect.fn('ChatRepository.schedule')(function* (
    snapshot: Effect.Effect<readonly Chat[]>,
  ) {
    if (!(yield* Ref.get(writable))) {
      return;
    }
    const fire = Effect.sleep('1 second').pipe(
      Effect.andThen(SynchronizedRef.set(timer, Option.none())),
      Effect.andThen(snapshot),
      Effect.flatMap(save),
      Effect.catch(logSaveFailure),
    );
    yield* SynchronizedRef.updateEffect(timer, (scheduled) =>
      Option.isSome(scheduled)
        ? Effect.succeed(scheduled)
        : fire.pipe(Effect.forkIn(scope), Effect.map(Option.some)),
    );
  });

  // Closing stops saving: a scheduled save is dropped, and one that is running finishes.
  yield* Effect.addFinalizer(() => Ref.set(writable, false).pipe(Effect.andThen(cancelScheduled)));

  return ChatRepository.of({ instanceId, load, save, schedule });
});

/**
 * The chat repository on the application database. It reads nothing until
 * `load`, and the saves it schedules end with it.
 */
export const layer = (options: ChatRepositoryOptions = {}) =>
  Layer.effect(ChatRepository, make(options));
