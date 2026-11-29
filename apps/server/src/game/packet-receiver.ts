// @effect-migrated
import { expectedCharacter } from '@wisp/protocol/character-key';
import type { Connection, GameEvent } from '@wisp/wow-bridge';
import { selectionValues } from '@wisp/agent/contract/ui-schema';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { routineInput, routineEvent } from '@wisp/protocol/routines';
import { Clock, Effect, Exit, FileSystem, Option, Path, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { replaceChat, SessionState } from '#/session';
import type { AccountModel, Chat, Message, Session } from '#/session';
import type { CapabilitySettings, IntegrationState } from '#/capabilities';
import type { McpCapabilities } from '#/integrations/mcp';
import type { ModelCatalog, ModelConnections } from '#/models';
import type { RoutineRepository } from '#/routines';
import type { PanelRepository } from '#/panels';
import { MemoryRepository, memoryView } from '#/memory';
import type { MemoryEdit } from '@wisp/agent/contract/memory';
import {
  characterIdentity,
  characterProfile,
  TurnContextCache,
  chooseChatModel,
  resumeChat,
  isEmptyDraft,
  newChat,
  openChat,
  promoteChat,
  isWorking,
  settleTurn,
  reviseReplyMessage,
} from '#/chat';
import type { CharacterProfile } from '#/chat';
import { errorMessage } from '#/platform/errors';
import type { UsageTelemetry } from '#/telemetry';
import { endSession, type AgentEngine } from '../agent/agent-session.ts';
import type { SnapshotPublisher } from './snapshot-publisher.ts';
import type { TurnRunner } from '#/turns';

// The addon's routine packets are strict, like the protocol schemas.
const decodeRoutineEvent = Schema.decodeUnknownOption(routineEvent, rejectUnknownKeys);
const decodeRoutineAction = Schema.decodeUnknownOption(routineInput, rejectUnknownKeys);

const nonnegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
/** When the first text of a quick question's reply showed in WoW, for the logs. */
const decodeFirstText = Schema.decodeUnknownOption(
  Schema.Struct({
    event: Schema.Literal('first_text'),
    messageId: Schema.String.check(Schema.isBetweenLength(1, 200)),
    totalMs: nonnegative,
    afterSendingMs: Schema.optional(nonnegative),
  }),
);

/** A packet asked for something its content or the chat's state does not allow. */
class PacketRefused extends Schema.TaggedError<PacketRefused>()('PacketRefused', {
  message: Schema.String,
}) {}

/** A model change the chat did not take, with the reason the addon shows. */
const modelRefused = (message: string) =>
  Effect.succeed({ fields: { modelError: message }, available: Option.none<AccountModel[]>() });

/** The message of whatever a background job died with, as a thrown error showed it. */
const defectMessage = (defect: unknown) =>
  defect instanceof Error ? defect.message : String(defect);

/** A field of an addon reply that may not be an object at all. */
const field = (value: unknown, key: string) =>
  Predicate.hasProperty(value, key) ? value[key] : undefined;

interface ReceiverDependencies {
  telemetry?: UsageTelemetry['Service'];
  engine: Pick<AgentEngine, 'end'>;
  request: Connection['request'];
  integrationState: IntegrationState['Service'];
  capabilitySettings: CapabilitySettings['Service'];
  models: Pick<ModelConnections['Service'], 'models'>;
  routineRepository: RoutineRepository['Service'];
  panelRepository: PanelRepository['Service'];
  /** Memory as the addon's memory page reads and edits it. */
  memoryRepository: MemoryRepository['Service'];
  catalog: Pick<ModelCatalog['Service'], 'refresh'>;
  /** Saves a capability the player switched in the addon, starting or stopping its MCP server. */
  setCapability: (
    id: string,
    enabled: boolean,
  ) => Effect.Effect<void, Effect.Error<ReturnType<McpCapabilities['Service']['setCapability']>>>;
  /** Runs the chats' turns; a cancel packet stops a turn as cancelled. */
  turns: Pick<TurnRunner['Service'], 'start' | 'run' | 'interrupt' | 'cancel'>;
  /** The folder the latest quick question's diagnostic is written to. */
  runtime: string;
  /** Told when routines or capabilities the snapshot shows change. */
  snapshot: Pick<SnapshotPublisher['Service'], 'invalidate'>;
  /** Records a character's name and moves its pre-GUID data before the packet is handled. */
  adoptCharacter?: (character: CharacterProfile) => Effect.Effect<void>;
}

/**
 * Handles the addon's packets on `SessionState`. A packet's bookkeeping is
 * staged and told to the subscribers with the update that ends it, so one
 * packet still makes one change. What a packet asks that takes longer (a
 * model change, a settings action, a capability switch, a memory edit) runs
 * in a fiber of its own, and its outcome is stored when it ends.
 */
export const createPacketReceiver = Effect.fnUntraced(function* (deps: ReceiverDependencies) {
  const session = yield* SessionState;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const {
    engine,
    request,
    integrationState,
    capabilitySettings,
    models,
    routineRepository,
    panelRepository,
    memoryRepository,
    catalog,
    setCapability,
    turns,
    runtime,
    snapshot,
  } = deps;
  const chatFor = (state: Session, id: string | undefined) =>
    state.chats.find((chat) => chat.id === id);
  const memorySnapshot = (identity: string | undefined) =>
    memoryView(identity).pipe(Effect.provideService(MemoryRepository, memoryRepository));
  let contextCache = new TurnContextCache();
  let lastDelivery = '';
  let activeSeenAt = 0;
  // Staged: the packet that asks for the chat tells the subscribers.
  const createChat = Effect.fnUntraced(function* (id: string, fields: Partial<Chat> = {}) {
    const chat: Chat = { ...newChat(id, (yield* session.get).activeTransport), ...fields };
    yield* session.stage((state) => ({ ...state, chats: [...state.chats, chat] }));
    return chat;
  });
  /** A quick question's chat: shown inline, and named without asking the model. */
  const inline = { inline: true, title: 'Quick question', titleGenerated: true };
  /** The chat `id` as the session holds it now. */
  const chatNow = (id: string) => Effect.map(session.get, (state) => chatFor(state, id));
  return Effect.fnUntraced(function* receive(packet: GameEvent) {
    const receivedAt = yield* Clock.currentTimeMillis;
    const before = yield* session.get;
    if (before.activeTransport && packet.session === before.activeTransport) {
      activeSeenAt = receivedAt;
    }
    const establishesSession =
      packet.type === 'hello' || (!before.activeTransport && packet.type === 'poll');
    if (!establishesSession && packet.session !== before.activeTransport) {
      return;
    }
    // The server has already selected the window that owns the connection.
    const beforeIntegrations = JSON.stringify(yield* capabilitySettings.snapshot);
    const newTransport = establishesSession && before.activeTransport !== packet.session;
    if (newTransport) {
      yield* Effect.logInfo('Game window connected').pipe(
        Effect.annotateLogs({
          event: 'transport.session_changed',
          reason: packet.takeover ? 'takeover' : packet.heartbeat ? 'heartbeat' : packet.type,
          previousIdleMs: before.activeTransport ? receivedAt - activeSeenAt : undefined,
        }),
      );
      activeSeenAt = receivedAt;
      contextCache = new TurnContextCache();
      lastDelivery = '';
      for (const chat of before.chats.filter(
        (chat) => chat.owner === before.activeTransport && isWorking(chat),
      )) {
        yield* turns.interrupt(chat);
        yield* session.stageChat(chat.id, (chat) => settleTurn(chat, 'interrupted'));
      }
      const transportSession = packet.session;
      yield* session.stage((state) => ({
        ...state,
        activeTransport: transportSession,
        currentCharacterKey: undefined,
        inlineChat: '',
        panelCommand: undefined,
        routineCommand: undefined,
        routinePresence: undefined,
      }));
      yield* integrationState.reset;
      const requestedChat = packet.chat;
      yield* session.stage((state) => ({
        ...state,
        activeChat: resumeChat(state.chats, requestedChat)?.id || '',
        memoryView: undefined,
      }));
      yield* Effect.forkDetach(catalog.refresh);
    }
    packet = { ...packet, context: contextCache.resolve(packet.context) };
    const questRevision = contextCache.revision;
    const characterRevision = contextCache.characterRevision;
    const revisions = yield* session.get;
    // The addon reads the revisions back with the next snapshot; they need none of their own.
    if (
      revisions.questRevision !== questRevision ||
      revisions.characterRevision !== characterRevision
    ) {
      yield* session.stage((state) => ({ ...state, questRevision, characterRevision }));
    }
    if ((yield* integrationState.receive(packet.integrations)) && deps.telemetry) {
      const report = yield* integrationState.report;
      if (Option.isSome(report)) yield* deps.telemetry.game(report.value.version);
    }
    if (JSON.stringify(yield* capabilitySettings.snapshot) !== beforeIntegrations) {
      yield* capabilitySettings.publish.pipe(
        Effect.catch((error) =>
          Effect.logWarning('Integration update failed').pipe(
            Effect.annotateLogs({
              event: 'integration.update_failed',
              error: errorMessage(error),
            }),
          ),
        ),
        Effect.forkDetach,
      );
      yield* snapshot.invalidate;
    }
    if (packet.heartbeat && !newTransport) {
      return;
    }
    const delivery = packet.transport?.delivery;
    if (delivery && delivery.messageId !== lastDelivery) {
      lastDelivery = delivery.messageId;
      yield* Effect.logInfo('Message delivery').pipe(
        Effect.annotateLogs({ event: 'transport.message_delivery', ...delivery }),
      );
    }
    if (packet.type === 'model_catalog') {
      yield* Effect.forkDetach(catalog.refresh);
      return;
    }
    if (packet.type === 'chat_model_set') {
      const current = yield* session.get;
      const existing = chatFor(current, packet.chat);
      const chat =
        existing ??
        (packet.data.inline && !current.deletedChatIds.has(packet.chat)
          ? yield* createChat(packet.chat)
          : undefined);
      if (!chat) {
        return;
      }
      const id = chat.id;
      if (packet.data.inline && !chat.messages.length) {
        yield* session.stage((state) => ({
          ...replaceChat(state, id, (chat) => ({ ...chat, ...inline }))[1],
          inlineChat: id,
        }));
      }
      const requestId = packet.requestId;
      const input = packet.data;
      const busy = new PacketRefused({
        message: 'Wait for this reply before changing model settings.',
      });
      /** The chat's new model settings, and the models it chose from. */
      const choose = Effect.gen(function* () {
        if (isWorking(chat)) {
          return yield* busy;
        }
        const loaded = yield* models.models;
        if (isWorking((yield* chatNow(id)) ?? chat)) {
          return yield* busy;
        }
        const selected = yield* Effect.fromResult(
          chooseChatModel(loaded, input.model, input.effort),
        );
        // The chat keeps its agent session: the agent replays each message's
        // provider-native data only to the model that wrote it.
        const fields: Partial<Chat> = { modelSettings: selected, modelError: undefined };
        return { fields, available: Option.some(loaded) };
      });
      // Not awaited: the answer is stored once the models are read.
      yield* choose.pipe(
        Effect.catch((error) => modelRefused(errorMessage(error))),
        Effect.catchDefect((defect) => modelRefused(errorMessage(defect))),
        Effect.flatMap(({ fields, available }) => {
          const edit = { ...fields, modelRequestId: requestId };
          return session.update((state) => {
            const [, next] = replaceChat(state, id, (chat) => ({ ...chat, ...edit }));
            return Option.isSome(available) ? { ...next, modelCatalog: available.value } : next;
          });
        }),
        Effect.forkDetach({ startImmediately: true }),
      );
      return;
    }
    if (packet.type === 'inline_status') {
      const data = packet.data;
      if (data?.event === 'first_text') {
        const timing = decodeFirstText(data);
        if (Option.isSome(timing)) {
          yield* Effect.logInfo('First text in WoW').pipe(
            Effect.annotateLogs({
              ...timing.value,
              event: 'chat.first_text_in_wow',
              chat: packet.chat,
            }),
          );
        }
        yield* session.commit;
        return;
      }
      const status = {
        at: receivedAt,
        event: String(data?.event ?? '').slice(0, 40),
        key: typeof data?.key === 'string' ? data.key.slice(0, 80) : undefined,
        action: typeof data?.action === 'string' ? data.action.slice(0, 120) : undefined,
        panelShown: data?.panelShown === true,
        hasReference: data?.hasReference === true,
        error: typeof data?.error === 'string' ? data.error.slice(0, 300) : undefined,
      };
      // Not awaited: the packet does not wait for the diagnostic.
      yield* fs
        .writeFileString(path.join(runtime, 'inline-status.json'), JSON.stringify(status, null, 2))
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning('Inline diagnostic save failed').pipe(
              Effect.annotateLogs({
                event: 'addon.inline_status_save_failed',
                error: errorMessage(error),
              }),
            ),
          ),
          Effect.forkDetach({ startImmediately: true }),
        );
      yield* session.commit;
      return;
    }
    if (packet.context) {
      const character = characterProfile(packet.context);
      if (character) {
        if (deps.adoptCharacter) yield* deps.adoptCharacter(character);
        if ((yield* session.get).currentCharacterKey !== character.key) {
          // A poll has no update at its end, so it tells the subscribers here.
          const store = packet.type === 'poll' ? session.update : session.stage;
          yield* store((state) => ({ ...state, currentCharacterKey: character.key }));
        }
      }
    }
    if (packet.type === 'routine_tick' || packet.type === 'routine_event') {
      const identity = characterIdentity(packet.context);
      const data = packet.data;
      if (!identity || Math.abs(receivedAt - packet.at * 1000) > 90000) {
        return;
      }
      const routinePresence = {
        identity,
        context: packet.context,
        ready: data?.ready === true,
        at: receivedAt,
        session: packet.session,
      };
      // For the routine scheduler; the snapshot does not show it.
      yield* session.stage((state) => ({ ...state, routinePresence }));
      if (
        packet.type === 'routine_event' &&
        (yield* capabilitySettings.enabled('tool:manage_routine'))
      ) {
        const event = decodeRoutineEvent({ event: data?.event, values: data?.values });
        if (Option.isSome(event)) {
          const logFailure = (error: unknown) =>
            Effect.logWarning('Routine event failed').pipe(
              Effect.annotateLogs({ event: 'routine.event_failed', error: errorMessage(error) }),
            );
          // Not awaited: the packet does not wait for the write.
          yield* routineRepository
            .observe(identity, event.value)
            .pipe(
              Effect.andThen(snapshot.invalidate),
              Effect.catch(logFailure),
              Effect.catchDefect(logFailure),
              Effect.forkDetach({ startImmediately: true }),
            );
        }
      }
      return;
    }
    if (packet.type === 'routine_action') {
      const identity = characterIdentity(packet.context);
      const input = decodeRoutineAction(packet.data);
      if (
        identity &&
        Option.isSome(input) &&
        ['pause', 'resume', 'remove'].includes(input.value.operation)
      ) {
        const logFailure = (error: unknown) =>
          Effect.logWarning('Routine action failed').pipe(
            Effect.annotateLogs({ event: 'routine.action_failed', error: errorMessage(error) }),
          );
        // Not awaited: the packet does not wait for the write.
        yield* routineRepository
          .mutate(identity, input.value)
          .pipe(
            Effect.andThen(snapshot.invalidate),
            Effect.catch(logFailure),
            Effect.catchDefect(logFailure),
            Effect.forkDetach({ startImmediately: true }),
          );
      }
      return;
    }
    if (packet.type === 'dismiss_tip' && packet.chat) {
      const chat = chatFor(yield* session.get, packet.chat);
      if (chat?.proactive) {
        yield* session.updateChat(chat.id, (chat) => ({ ...chat, dismissed: true }));
      }
      return;
    }
    if (packet.type === 'panel_ask' && packet.key && packet.nodeId) {
      const identity = characterIdentity(packet.context);
      const saved = identity
        ? yield* panelRepository.list(identity).pipe(
            // The button does nothing, as it would for a panel that is gone.
            Effect.catch((error) =>
              Effect.logWarning('Panel read failed').pipe(
                Effect.annotateLogs({ event: 'panel.ask_failed', error: errorMessage(error) }),
                Effect.as([]),
              ),
            ),
          )
        : [];
      const panel = saved.find((p) => p.id === packet.key);
      const node = panel?.ui.find((n) => n.id === packet.nodeId);
      if (!panel || node?.kind !== 'button' || node.action.kind !== 'ask') {
        return;
      }
      const values = selectionValues(panel.ui, packet.values);
      if (!values) {
        return;
      }
      const id = packet.chat || 'panel-' + (yield* random.uuidV4());
      const chat =
        chatFor(yield* session.get, id) ??
        (yield* createChat(id, { inline: true, title: panel.title, titleGenerated: true }));
      // Told before the turn starts, which tells them again in the same go.
      yield* session.update((state) => ({ ...state, inlineChat: id }));
      yield* turns.start({
        chat,
        text:
          node.action.prompt +
          '\n\nPersistent panel: ' +
          panel.id +
          '\nSelected values: ' +
          JSON.stringify(values),
        messageId: packet.messageId,
        context: packet.context,
      });
      return;
    }
    if (packet.type === 'ui_action') {
      const current = yield* session.get;
      const chat = chatFor(current, packet.chat),
        message = chat?.messages.find((m) => m.id === packet.messageId);
      const node = message?.ui?.find((n) => n.id === packet.nodeId);
      if (
        !chat ||
        !message ||
        chat.owner !== current.activeTransport ||
        chat.status === 'working' ||
        node?.kind !== 'button'
      ) {
        return;
      }
      /** Tells the player `text` in the chat, as a system message. */
      const notify = (text: string) =>
        session.updateChat(chat.id, (chat) => ({
          ...chat,
          messages: [...chat.messages, { role: 'system', text }],
        }));
      const button = node.action;
      const ask = (prompt: string) =>
        Effect.gen(function* () {
          const values = selectionValues(message.ui || [], packet.values);
          if (!values) {
            // Reported as a failure of the action is reported.
            yield* notify('Invalid panel input');
            return;
          }
          yield* turns.run({
            chat,
            text: prompt + '\n\nSelected panel values: ' + JSON.stringify(values),
            context: packet.context,
          });
        });
      const settings = Effect.fnUntraced(function* (undo: boolean, transactionId: string) {
        const tool = undo ? 'undo_settings' : 'update_settings';
        if (!(yield* capabilitySettings.enabled('tool:' + tool))) {
          return yield* new PacketRefused({ message: 'This tool is disabled in Settings' });
        }
        const identity = characterIdentity(packet.context);
        const { characterKey } = (yield* chatNow(chat.id)) ?? chat;
        if (identity && characterKey && identity !== characterKey) {
          return yield* new PacketRefused({
            message: 'Character identity changed; ask again for this character',
          });
        }
        const id = yield* random.uuidV4();
        const action = {
          kind: tool,
          args: undo ? { transactionId } : { operation: 'apply', transactionId },
          expectedCharacter: expectedCharacter(identity ?? characterKey),
        };
        yield* session.updateChat(chat.id, (chat) => ({ ...chat, status: 'working' }));
        const reply = yield* Effect.exit(
          session.get.pipe(
            Effect.flatMap((state) =>
              request({
                chat: chat.id,
                session: state.activeTransport,
                operation: { kind: 'act', action },
              }),
            ),
          ),
        );
        /** What the result leaves in the chat. */
        const applied = (result: unknown) => {
          const verified =
            field(result, 'status') === 'completed' &&
            Boolean(field(field(result, 'data'), 'verified'));
          // The addon's failures carry their reason as text.
          const error = field(result, 'error');
          const outcome = {
            id: 'settings-' + id,
            role: 'system' as const,
            text: verified
              ? undo
                ? 'Settings restored.'
                : 'Settings applied. You can undo these changes.'
              : 'Settings were not applied: ' +
                (Predicate.isString(error) && error ? error : 'Verification failed.'),
          };
          const undoId = node.id.slice(0, 55) + '_undo';
          const undoNode = {
            id: undoId,
            parent: node.parent,
            kind: 'button' as const,
            label: 'Undo changes',
            action: { kind: 'undo_settings' as const, transactionId },
          };
          // The applied settings can be undone from the message that applied them.
          const offerUndo = (message: Message): Message =>
            message.ui?.some((n) => n.id === undoId)
              ? message
              : { ...message, ui: [...(message.ui ?? []), undoNode] };
          return (chat: Chat): Chat => {
            const index = chat.messages.findIndex((m) => m.id === packet.messageId);
            const target = chat.messages[index];
            const messages =
              !undo && verified && target
                ? chat.messages.with(index, reviseReplyMessage(target, offerUndo))
                : chat.messages;
            return { ...chat, lastUIResult: result, messages: [...messages, outcome] };
          };
        };
        // The chat settles as done however the action ends.
        yield* session.updateChat(chat.id, (chat) => ({
          ...(Exit.isSuccess(reply) ? applied(reply.value)(chat) : chat),
          status: 'done',
        }));
        return yield* reply;
      });
      const act =
        button.kind === 'ask'
          ? ask(button.prompt)
          : settings(button.kind === 'undo_settings', button.transactionId);
      // Not awaited: the action's outcome is told in the chat when it ends.
      yield* act.pipe(
        Effect.asVoid,
        Effect.catch((error) => notify(error.message)),
        Effect.catchDefect((defect) => notify(defectMessage(defect))),
        Effect.forkDetach({ startImmediately: true }),
      );
      return;
    }
    if (
      packet.type === 'inline_say' &&
      packet.chat &&
      typeof packet.text === 'string' &&
      packet.text.length <= 16000 &&
      !(yield* session.get).deletedChatIds.has(packet.chat)
    ) {
      const chat =
        chatFor(yield* session.get, packet.chat) ?? (yield* createChat(packet.chat, inline));
      if (!chat.inline) {
        return;
      }
      const id = chat.id;
      // Told before the turn starts, which tells them again in the same go.
      yield* session.update((state) => ({ ...state, inlineChat: id }));
      yield* turns.start({
        chat,
        text: packet.text,
        messageId: packet.messageId,
        context: packet.context,
      });
      return;
    }
    if (packet.type === 'promote_inline' && packet.chat) {
      const chat = chatFor(yield* session.get, packet.chat);
      if (chat?.inline) {
        const id = chat.id;
        yield* session.update((state) => ({
          ...replaceChat(state, id, promoteChat)[1],
          activeChat: id,
          inlineChat: '',
        }));
      }
      return;
    }
    if (packet.type === 'capability_set') {
      const transportSession = (yield* session.get).activeTransport;
      const requestId = packet.requestId;
      const sameTransport = (state: Session) => state.activeTransport === transportSession;
      const { key, enabled } = packet;
      const failed = (message: string) =>
        session.update((state) =>
          sameTransport(state) ? { ...state, capabilityError: { requestId, message } } : state,
        );
      // Not awaited: the setting shows once it is saved.
      yield* Effect.gen(function* () {
        if (typeof key !== 'string' || typeof enabled !== 'boolean') {
          return yield* new PacketRefused({ message: 'Invalid capability setting' });
        }
        yield* setCapability(key, enabled);
        yield* session.update((state) =>
          sameTransport(state)
            ? {
                ...state,
                capabilityAcks: { ...state.capabilityAcks, [key]: requestId || '' },
                capabilityError: undefined,
              }
            : state,
        );
      }).pipe(
        Effect.catch((error) => failed(error.message)),
        Effect.catchDefect((defect) => failed(defectMessage(defect))),
        Effect.forkDetach({ startImmediately: true }),
      );
      // What this packet staged shows now; the setting shows once it is saved.
      yield* session.commit;
      return;
    }
    if (
      packet.type === 'memory_list' ||
      packet.type === 'memory_save' ||
      packet.type === 'memory_remove'
    ) {
      const identity = characterIdentity(packet.context),
        transportSession = (yield* session.get).activeTransport;
      const requestId = packet.requestId;
      // A view is stored for the request it answers, on the transport that asked.
      const awaited = (state: Session) =>
        state.activeTransport === transportSession && state.memoryViewRequest === requestId;
      const unavailable = (error: unknown) =>
        session.update((state) =>
          awaited(state)
            ? {
                ...state,
                memoryView: { status: 'unavailable', error: errorMessage(error), requestId },
              }
            : state,
        );
      // Told before the request runs; its view is told when it arrives.
      yield* session.update((state) => ({ ...state, memoryViewRequest: requestId }));
      yield* Effect.gen(function* () {
        if (packet.type !== 'memory_list') {
          if (packet.slot !== 'preferences' && packet.slot !== 'character') {
            return yield* new PacketRefused({ message: 'Invalid memory scope' });
          }
          const owner = packet.slot === 'preferences' ? 'local-player' : identity;
          if (!owner || typeof packet.key !== 'string') {
            return yield* new PacketRefused({
              message: 'A fresh character identity and memory key are required',
            });
          }
          const scope = { slot: packet.slot, owner };
          const key = packet.key;
          let edit: MemoryEdit;
          if (packet.type === 'memory_save') {
            if (typeof packet.text !== 'string') {
              return yield* new PacketRefused({ message: 'Memory text is required' });
            }
            edit = { operation: 'save', key, text: packet.text };
          } else {
            edit = { operation: 'remove', key };
          }
          yield* memoryRepository.update(scope, edit);
        }
        const view = yield* memorySnapshot(identity);
        yield* session.update((state) =>
          awaited(state) ? { ...state, memoryView: { ...view, requestId } } : state,
        );
      }).pipe(
        Effect.catch(unavailable),
        Effect.catchDefect(unavailable),
        Effect.forkDetach({ startImmediately: true }),
      );
      return;
    }
    if (packet.type === 'delete' && packet.chat) {
      const deleted = packet.chat;
      const removed = chatFor(yield* session.get, deleted);
      if (removed) {
        yield* turns.interrupt(removed);
      }
      // The session the interrupted turn left the chat on.
      const ended = (yield* chatNow(deleted)) ?? removed;
      const nextChat = packet.nextChat;
      yield* session.update((state) => {
        const chats = state.chats.filter((c) => c.id !== deleted);
        return {
          ...state,
          deletedChatIds: new Set([...state.deletedChatIds, deleted]),
          chats,
          activeChat: resumeChat(chats, nextChat)?.id || '',
        };
      });
      yield* endSession(engine, ended?.agentSession);
      return;
    }
    if (
      packet.chat &&
      (yield* session.get).deletedChatIds.has(packet.chat) &&
      packet.type !== 'hello'
    ) {
      yield* session.commit;
      return;
    }
    const chatId = packet.chat;
    if (packet.type === 'hello') {
      yield* session.stage((state) => ({
        ...state,
        activeChat: resumeChat(state.chats, chatId)?.id || '',
      }));
    } else if (chatId && ['new', 'say', 'select'].includes(packet.type)) {
      yield* session.stage((state) => ({
        ...state,
        chats: state.chats.filter((chat) => chat.id === chatId || !isEmptyDraft(chat)),
        activeChat: chatId,
      }));
    }
    if (['new', 'say'].includes(packet.type) && chatId && !chatFor(yield* session.get, chatId)) {
      yield* createChat(chatId);
    }
    if (
      packet.type === 'say' &&
      chatId &&
      typeof packet.text === 'string' &&
      packet.text.length <= 16000
    ) {
      const found = chatFor(yield* session.get, chatId);
      // A routine's run becomes a conversation of its own once the player answers it.
      const chat =
        found?.routineId && found.status !== 'working'
          ? Option.getOrUndefined(
              yield* session.stageChat(chatId, (chat) => ({
                ...chat,
                proactive: false,
                dismissed: true,
              })),
            )
          : found;
      if (chat) {
        yield* turns.start({
          chat,
          text: packet.text,
          messageId: packet.messageId,
          context: packet.context,
        });
      }
    }
    if (packet.type === 'retry') {
      const chat = chatFor(yield* session.get, chatId);
      const message = chat?.messages.findLast((entry) => entry.role === 'user');
      if (chat?.status === 'error' && message?.id) {
        yield* turns.start({
          chat,
          text: message.text,
          messageId: message.id,
          context: packet.context,
        });
      }
    }
    if (packet.type === 'select') {
      const chat = chatFor(yield* session.get, chatId);
      if (chat) {
        if (chat.status !== 'working') {
          yield* session.stageChat(chat.id, (chat) => openChat(chat));
        }
      }
    }
    if (packet.type === 'cancel') {
      const chat = chatFor(yield* session.get, chatId);
      if (chat) {
        yield* turns.cancel(chat);
      }
    }
    // Tells the subscribers what this packet staged and edited in its chats.
    if (packet.type !== 'poll') {
      yield* session.commit;
    }
  });
});
