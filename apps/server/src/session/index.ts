// @effect-migrated
import { Context, Effect, Layer, Option, Stream, SubscriptionRef } from 'effect';
import type { Chat } from './chat.ts';

export {
  agentCall,
  agentChat,
  finishing,
  hostFailure,
  presentation as makeAgentPresentation,
  requireEnabled,
  ToolCallRefused,
  withinLimit,
} from './agent-calls.ts';
export { Activity, Chat, ChatStatus, ChatUsage, Message, ReplyPart } from './chat.ts';

/** A model the player's connections offer, as the session's model catalog lists it. */
export interface AccountModel {
  slug: string;
  displayName: string;
  efforts: string[];
  defaultEffort?: string;
  contextWindow?: number;
  /** Where the model comes from (a connection name or ChatGPT); pickers group by it. */
  group?: string;
}

/** The memory page the addon shows, or why it could not be read. */
export interface MemoryView {
  readonly entries?: readonly unknown[];
  readonly status: string;
  readonly error?: string;
  readonly requestId?: string;
}

/** A panel the desktop asked the addon to show or hide. */
export interface PanelCommand {
  readonly seq: number;
  readonly id: string;
  readonly characterKey: string;
  readonly action: 'show' | 'hide';
}

/** The character the addon last reported for routines, and whether it can run one. */
export interface RoutinePresence {
  readonly identity: string;
  readonly context: unknown;
  readonly ready: boolean;
  readonly at: number;
  readonly session: string;
}

/** What the server knows about the game session and its conversations. */
export interface Session {
  /**
   * The conversations. A chat is never edited in place: `SessionState.updateChat`
   * stores the next one.
   */
  readonly chats: readonly Chat[];
  readonly activeTransport: string;
  readonly questRevision?: number;
  readonly characterRevision?: number;
  readonly activeChat: string;
  readonly inlineChat: string;
  readonly currentCharacterKey?: string;
  readonly routineCommand?: { readonly seq: number; readonly id: string };
  readonly panelCommand?: PanelCommand;
  readonly memoryView?: MemoryView;
  readonly memoryViewRequest?: string;
  readonly modelCatalog: readonly AccountModel[];
  readonly modelCatalogError?: string;
  readonly capabilityAcks: Readonly<Record<string, string>>;
  readonly capabilityError?: { readonly requestId?: string; readonly message: string };
  readonly routinePresence?: RoutinePresence;
  readonly deletedChatIds: ReadonlySet<string>;
}

/** A session with `chats` and nothing else known yet. */
export const initialSession = (chats: readonly Chat[] = []): Session => ({
  chats,
  activeTransport: '',
  activeChat: '',
  inlineChat: '',
  modelCatalog: [],
  capabilityAcks: {},
  deletedChatIds: new Set(),
});

/**
 * The server's session. Whatever reacts to it (the addon snapshot, chat
 * persistence) subscribes to `changes`.
 */
export class SessionState extends Context.Service<
  SessionState,
  {
    /** The session as it is now. */
    readonly get: Effect.Effect<Session>;
    /**
     * Each session an update stores, starting with the next one. Every update
     * stores a new value, so a subscriber can tell by identity whether it has
     * seen one. Updates made together may arrive in one array.
     */
    readonly changes: Stream.Stream<Session>;
    /** Stores what `f` returns and tells the subscribers. */
    readonly update: (f: (session: Session) => Session) => Effect.Effect<void>;
    /**
     * Stores what `f` returns without telling the subscribers, who see it with
     * the next `update` or `commit`: for bookkeeping that needs no snapshot of
     * its own (the addon's context revisions, routine presence), and for what
     * a packet changes before the update that ends it.
     */
    readonly stage: (f: (session: Session) => Session) => Effect.Effect<void>;
    /**
     * Replaces the chat `id` with what `f` returns and tells the subscribers,
     * as `update` does. Returns the chat it stored, or none when the session
     * has no chat `id`; the subscribers are told either way.
     */
    readonly updateChat: (
      id: string,
      f: (chat: Chat) => Chat,
    ) => Effect.Effect<Option.Option<Chat>>;
    /** Replaces the chat `id` like `updateChat`, without telling the subscribers, as `stage` does. */
    readonly stageChat: (id: string, f: (chat: Chat) => Chat) => Effect.Effect<Option.Option<Chat>>;
    /**
     * Tells the subscribers about the session as it is: what `stage` and
     * `stageChat` stored, such as a packet's changes before the update that
     * ends it, and the reply previews a turn published, which live beside the
     * chats (`chat/replies/content.ts`) rather than in them.
     */
    readonly commit: Effect.Effect<void>;
  }
>()('@wisp/server/session/SessionState') {}

/**
 * `session` with its chat `id` replaced by what `f` returns, and that chat,
 * if the session has one. Only the first chat with that id is replaced.
 */
export const replaceChat = (
  session: Session,
  id: string,
  f: (chat: Chat) => Chat,
): readonly [Option.Option<Chat>, Session] => {
  const index = session.chats.findIndex((chat) => chat.id === id);
  const current = session.chats[index];
  if (current === undefined) {
    return [Option.none(), session];
  }
  const next = f(current);
  return [Option.some(next), { ...session, chats: session.chats.with(index, next) }];
};

/** A stored session, and whether storing it told the subscribers. */
interface Stored {
  readonly session: Session;
  readonly told: boolean;
}

/** Session state that starts as `initial`. */
export const make = Effect.fnUntraced(function* (initial: Session) {
  const ref = yield* SubscriptionRef.make<Stored>({ session: initial, told: false });
  const update = (f: (session: Session) => Session) =>
    SubscriptionRef.update(ref, ({ session }): Stored => {
      const next = f(session);
      // A copy when `f` changed nothing in the record, so each update is a new value.
      return { session: next === session ? { ...next } : next, told: true };
    });
  const editChat = (told: boolean) => (id: string, f: (chat: Chat) => Chat) =>
    SubscriptionRef.modify(ref, ({ session }): readonly [Option.Option<Chat>, Stored] => {
      const [chat, next] = replaceChat(session, id, f);
      // A copy when there was no such chat, so a told change is still a new value.
      return [chat, { session: next === session ? { ...next } : next, told }];
    });
  return SessionState.of({
    get: SubscriptionRef.get(ref).pipe(Effect.map(({ session }) => session)),
    changes: SubscriptionRef.changes(ref).pipe(
      // The first element is the value when the stream starts.
      Stream.drop(1),
      Stream.filter(({ told }) => told),
      Stream.map(({ session }) => session),
    ),
    update,
    stage: (f) =>
      SubscriptionRef.update(ref, ({ session }): Stored => ({ session: f(session), told: false })),
    updateChat: editChat(true),
    stageChat: editChat(false),
    commit: update((session) => session),
  });
});

/** Session state that starts as `initial`. */
export const layerFrom = (initial: Session) => Layer.effect(SessionState, make(initial));

/** Session state that starts with no chats and no game session. */
export const layer = layerFrom(initialSession());
