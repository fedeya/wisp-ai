// @effect-migrated
import { integrationContext, type CapabilityView } from '@wisp/protocol/capabilities';
import { Effect, Option, Predicate, Schema } from 'effect';
import type { Chat, Message } from '#/session';
import { linkedReferences } from './references.ts';
import type { TurnInput } from '@wisp/agent/engine';
import { replyContent } from './replies/content.ts';
export { conversationTitle } from './conversation-title.ts';

/** A measure the addon reports: a finite number. */
const Measure = Schema.Finite;
const NonNegative = Schema.isGreaterThanOrEqualTo(0);

/** The quest log the addon sent with a message, as far as the turn's context keeps it. */
const QuestSummary = Schema.Struct({
  status: Schema.Literal('available'),
  data: Schema.Struct({
    quests: Schema.Array(
      Schema.Struct({
        id: Schema.Int.check(Schema.isGreaterThan(0)),
        title: Schema.String.check(Schema.isMaxLength(500)),
        level: Schema.optional(Measure),
        rewardXP: Schema.optional(Measure.check(NonNegative)),
        complete: Schema.optional(Schema.Boolean),
        objectives: Schema.Array(
          Schema.Struct({
            text: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
            finished: Schema.optional(Schema.Boolean),
            numFulfilled: Schema.optional(Measure.check(NonNegative)),
            numRequired: Schema.optional(Measure.check(NonNegative)),
          }),
        ).check(Schema.isMaxLength(40)),
      }),
    ).check(Schema.isMaxLength(40)),
    count: Schema.Int.check(NonNegative),
    truncated: Schema.Boolean,
  }),
});
type QuestSummary = typeof QuestSummary.Type;
const decodeQuestSummary = Schema.decodeUnknownOption(QuestSummary);

/** The character the addon sent with a message. */
const CharacterSummary = Schema.Struct({
  status: Schema.Literal('available'),
  data: Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1)),
    // WoW Forever has no realms, so the client reports an empty one.
    realm: Schema.String,
    level: Schema.optional(Measure),
    class: Schema.optional(Schema.String),
    race: Schema.optional(Schema.String),
    faction: Schema.optional(Schema.String),
    game: Schema.optional(Schema.String),
    version: Schema.optional(Schema.String),
    build: Schema.optional(Schema.String),
    guid: Schema.optional(Schema.String),
  }),
});
type CharacterSummary = typeof CharacterSummary.Type;
const decodeCharacterSummary = Schema.decodeUnknownOption(CharacterSummary);

/** Whether the player is in a group, and its size. */
const GroupSummary = Schema.Struct({
  status: Schema.Literal('available'),
  data: Schema.Struct({
    inGroup: Schema.Boolean,
    raid: Schema.Boolean,
    size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 })),
  }),
});
const decodeGroupSummary = Schema.decodeUnknownOption(GroupSummary);

// A revision is meaningful only within this addon session and character.
// Missing/mismatched revisions fall back to tools, never the last known log.
export class TurnContextCache {
  private character?: { revision: number; section: CharacterSummary };
  get characterRevision() {
    return this.character?.revision || 0;
  }
  private cached?: { revision: number; identity: string; quests: QuestSummary };
  get revision() {
    return this.cached?.revision || 0;
  }
  resolve(value: unknown): unknown {
    let input = record(value);
    const characterRevision = input.characterRevision;
    if (Number.isSafeInteger(characterRevision) && Number(characterRevision) > 0) {
      const sections = record(input.sections),
        current = decodeCharacterSummary(sections.character);
      if (Option.isSome(current)) {
        if (!this.character || Number(characterRevision) >= this.character.revision) {
          this.character = { revision: Number(characterRevision), section: current.value };
        }
      } else if (
        !Object.hasOwn(sections, 'character') &&
        this.character &&
        this.character.revision === characterRevision
      ) {
        input = { ...input, sections: { ...sections, character: this.character.section } };
        value = input;
      }
    }
    const identity = characterIdentity(input);
    const revision = input.questRevision;
    if (!identity || !Number.isSafeInteger(revision) || Number(revision) <= 0) {
      return value;
    }
    const summary = decodeQuestSummary(record(input.sections).quests);
    if (Option.isSome(summary)) {
      if (
        !this.cached ||
        this.cached.identity !== identity ||
        Number(revision) >= this.cached.revision
      ) {
        this.cached = { revision: Number(revision), identity, quests: summary.value };
      }
      return { ...input, sections: { ...record(input.sections), quests: summary.value } };
    }
    if (this.cached?.identity === identity && this.cached.revision === revision) {
      return { ...input, sections: { ...record(input.sections), quests: this.cached.quests } };
    }
    return value;
  }
}

type QuestOwner = Pick<Chat, 'id' | 'owner' | 'characterKey'>;
/** Each chat's quest log from the turn it runs, by chat id: a chat is replaced, not edited. */
const turnQuests = new Map<
  string,
  {
    owner: string;
    identity: string;
    capturedAt: number;
    quests: QuestSummary;
  }
>();

/**
 * Forgets the quest log of the chat's turn once it ended; only a running
 * turn's tools read it, and a chat's id stays in the map otherwise.
 */
export function forgetTurnQuests(chatId: string) {
  turnQuests.delete(chatId);
}

// Readings stay in server memory, separate from prompts and persisted chats.
// A new turn always replaces its reading, even when the snapshot is missing.
export function rememberTurnQuests(chat: QuestOwner, context: unknown) {
  turnQuests.delete(chat.id);
  const input = record(context),
    identity = characterIdentity(input);
  const summary = decodeQuestSummary(record(input.sections).quests);
  if (
    identity &&
    identity === chat.characterKey &&
    typeof input.capturedAt === 'number' &&
    Option.isSome(summary) &&
    !summary.value.data.truncated
  ) {
    turnQuests.set(chat.id, {
      owner: chat.owner,
      identity,
      capturedAt: input.capturedAt,
      quests: summary.value,
    });
  }
}

/**
 * The character sections a tool asked for: the quest log this turn was sent
 * with, unless `refresh` or the character changed, and the rest from `query`.
 */
export const queryCharacterSections = Effect.fnUntraced(function* <E, R>(
  chat: QuestOwner,
  sections: readonly string[],
  query: (sections: string[]) => Effect.Effect<Record<string, unknown>, E, R>,
  refresh = false,
) {
  const cached = turnQuests.get(chat.id);
  const requested = [...new Set(sections)];
  if (
    refresh ||
    !requested.includes('quests') ||
    !cached ||
    cached.identity !== chat.characterKey ||
    cached.owner !== chat.owner
  ) {
    return yield* query(requested);
  }
  const remaining = requested.filter((section) => section !== 'quests');
  const result = remaining.length
    ? yield* query(remaining)
    : {
        capturedAt: cached.capturedAt,
        source: 'WoW addon live API',
        cache: 'verified at turn submission',
      };
  return {
    ...result,
    sections: {
      ...record(result.sections),
      quests: { ...cached.quests, capturedAt: cached.capturedAt },
    },
  };
});

/** `value` as an object to read fields of, or an empty one. */
const record = (value: unknown): { readonly [key: PropertyKey]: unknown } =>
  Predicate.isObject(value) ? value : {};

const fields = {
  character: ['name', 'realm', 'level', 'class', 'race', 'faction', 'game', 'version', 'build'],
  location: ['zone', 'subzone', 'mapId', 'x', 'y'],
} as const;
export function basicGameContext(value: unknown) {
  const input = record(value),
    sections = record(input.sections);
  const output: Record<string, unknown> = {};
  for (const name of ['character', 'location'] as const) {
    const section = record(sections[name]),
      data = record(section.data);
    output[name] =
      section.status === 'available'
        ? {
            status: 'available',
            data: Object.fromEntries(
              fields[name]
                .filter((key) => ['string', 'number'].includes(typeof data[key]))
                .map((key) => [key, data[key]]),
            ),
          }
        : {
            status: 'unavailable',
            error:
              'No fresh addon reading was supplied for this message. Query this section if needed.',
          };
  }
  // Only whether there is a group and its size, so the agent knows to read the
  // members; older addons send no group reading and the key is left out.
  const group = decodeGroupSummary(sections.group);
  if (Option.isSome(group)) {
    output.group = group.value;
  }
  return {
    capturedAt: typeof input.capturedAt === 'number' ? input.capturedAt : undefined,
    source: 'WoW addon live API',
    sections: output,
  };
}
export interface CharacterProfile {
  /** `[game, guid]`, or `[game, realm, name]` from an addon that sends no GUID. */
  key: string;
  game: string;
  realm: string;
  name: string;
  guid?: string;
}
export function characterProfile(value: unknown): CharacterProfile | undefined {
  const sections = record(record(value).sections),
    section = record(sections.character),
    data = record(section.data);
  if (
    section.status !== 'available' ||
    typeof data.name !== 'string' ||
    !data.name ||
    typeof data.realm !== 'string'
  ) {
    return;
  }
  const game = typeof data.game === 'string' && data.game ? data.game : 'WoW Forever';
  const guid = typeof data.guid === 'string' && data.guid ? data.guid : undefined;
  const key = JSON.stringify(guid ? [game, guid] : [game, data.realm, data.name]);
  return { key, game, realm: data.realm, name: data.name, ...(guid ? { guid } : {}) };
}
export function characterIdentity(value: unknown): string | undefined {
  return characterProfile(value)?.key;
}
/** A player's turn: their text and the game and chat context the model reads with it. */
export function turnInput(
  text: string,
  context: unknown,
  chat: Pick<Chat, 'id' | 'title' | 'titleGenerated' | 'lastUIResult' | 'proactive' | 'routineId'>,
  capabilities?: CapabilityView[],
): TurnInput {
  const references = linkedReferences(text);
  return {
    text,
    context: [
      { name: 'game_context', data: basicGameContext(context) },
      ...(capabilities
        ? [{ name: 'integrations_context', data: integrationContext(capabilities) }]
        : []),
      {
        name: 'conversation_context',
        data: {
          id: chat.id,
          title: chat.title,
          automatic: chat.proactive === true,
          routineId: chat.routineId,
        },
      },
      ...(references.length ? [{ name: 'linked_references', data: references }] : []),
      ...(chat.lastUIResult ? [{ name: 'last_ui_result', data: chat.lastUIResult }] : []),
    ],
  };
}
/** The turn with the chat's recent visible messages, for a session that starts mid-chat. */
export function withConversationHistory(input: TurnInput, messages: readonly Message[]): TurnInput {
  const currentUser = messages.findLastIndex((message) => message.role === 'user');
  const history = messages
    .slice(0, currentUser < 0 ? messages.length : currentUser)
    .flatMap((message) => {
      if ((message.role !== 'user' && message.role !== 'assistant') || message.streaming) {
        return [];
      }
      const content = message.role === 'assistant' ? replyContent(message) : message;
      return content?.role === message.role && content.text.trim()
        ? [{ role: message.role, text: content.text }]
        : [];
    })
    .slice(-12)
    .map((message) => ({ role: message.role, text: message.text.slice(0, 2000) }));
  return history.length ? { ...input, history } : input;
}
