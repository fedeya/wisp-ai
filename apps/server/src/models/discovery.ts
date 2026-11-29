// @effect-migrated
import { Option, Result, Schema } from 'effect';
import {
  contextWindow,
  discoveredConnectionModel,
  reasoningEffort,
} from '@wisp/protocol/providers';
import type { DiscoveredConnectionModel, ProviderId } from '@wisp/protocol/providers';
import { modelReasoningEfforts, modelToolSupport, modelContextWindow } from '@wisp/agent/models';

/**
 * A field a model list may leave out or send as null; either reads as absent.
 * A value of another type rejects the model that carries it.
 */
const optional = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));

const text = optional(Schema.String);
const texts = optional(Schema.Array(Schema.String));
const flag = optional(Schema.Boolean);
const size = optional(Schema.Number);

/**
 * What discovery reads of a listed model. Each provider's schema decodes the
 * fields its own model list has into these.
 */
interface ListedModel {
  readonly id: string;
  /** The display name the list gives, if any. */
  readonly name?: string | null | undefined;
  /** What the model is: `chat` or `image` at Together, `language` at the Gateway. */
  readonly type?: string | null | undefined;
  readonly contextWindow?: number | null | undefined;
  /** Whether the model calls tools, when the list says. */
  readonly tools?: boolean | null | undefined;
  /** The generation methods Google lists; only `generateContent` models can chat. */
  readonly methods?: readonly string[] | null | undefined;
  /** The Gateway's tags, such as `tool-use`. */
  readonly tags?: readonly string[] | null | undefined;
  /** The reasoning efforts the Gateway advertises. */
  readonly efforts?: readonly string[] | null | undefined;
}

/** A model of an OpenAI-style list: `{ data: [{ id }] }`. */
const OpenAIModel = Schema.Struct({ id: Schema.String });

/** Anthropic's models: `{ data: [{ id, display_name, max_input_tokens }] }`. */
const AnthropicModel = Schema.Struct({
  id: Schema.String,
  display_name: text,
  max_input_tokens: size,
});

/** OpenRouter's models: `{ data: [{ id, name, context_length, supported_parameters }] }`. */
const OpenRouterModel = Schema.Struct({
  id: Schema.String,
  name: text,
  context_length: size,
  supported_parameters: texts,
});

const EffortOption = Schema.Struct({ type: Schema.String, values: texts });

/** The Vercel AI Gateway's models: `{ data: [{ id, name, type, context_window, tags, reasoning_options }] }`. */
const GatewayModel = Schema.Struct({
  id: Schema.String,
  name: text,
  type: text,
  context_window: size,
  tags: texts,
  reasoning_options: optional(Schema.Array(EffortOption)),
});

/** Groq's models: `{ data: [{ id, context_window }] }`. */
const GroqModel = Schema.Struct({ id: Schema.String, context_window: size });

/** Mistral's models: `{ data: [{ id, name, max_context_length, capabilities }] }`. */
const MistralModel = Schema.Struct({
  id: Schema.String,
  name: text,
  max_context_length: size,
  capabilities: optional(Schema.Struct({ function_calling: flag })),
});

/** Together's models: a bare array of `{ id, display_name, type, context_length }`. */
const TogetherModel = Schema.Struct({
  id: Schema.String,
  display_name: text,
  type: text,
  context_length: size,
});

/** Fireworks' OpenAI-style models: `{ data: [{ id, supports_tools, context_length }] }`. */
const FireworksModel = Schema.Struct({
  id: Schema.String,
  supports_tools: flag,
  context_length: size,
});

/** Cohere's models: `{ models: [{ name, features, context_length }] }`. */
const CohereModel = Schema.Struct({ name: Schema.String, features: texts, context_length: size });

/** Google's models: `{ models: [{ name: 'models/…', displayName, inputTokenLimit, supportedGenerationMethods }] }`. */
const GoogleModel = Schema.Struct({
  name: Schema.String,
  displayName: text,
  inputTokenLimit: size,
  supportedGenerationMethods: texts,
});

/**
 * A model a local or OpenAI-compatible server lists. Their lists differ, so
 * the fields of the common ones are read: LM Studio, Ollama, vLLM, LiteLLM.
 */
const CompatibleModel = Schema.Struct({
  id: Schema.String,
  name: text,
  context_window: size,
  context_length: size,
  max_context_length: size,
  supported_parameters: texts,
});

/** How one provider's model list reads: its rows, and each row's fields. */
interface ListFormat {
  /** The rows of a body, or none when the body is not this provider's list. */
  readonly rows: (body: unknown) => Option.Option<readonly unknown[]>;
  /** A row's fields, or why the row is not one of this provider's models. */
  readonly model: (row: unknown) => Result.Result<ListedModel, Schema.SchemaError>;
}

const rows = Schema.Array(Schema.Unknown);
const inData = Schema.decodeUnknownOption(Schema.Struct({ data: rows }));
const inModels = Schema.decodeUnknownOption(Schema.Struct({ models: rows }));
const bare = Schema.decodeUnknownOption(rows);

const dataRows = (body: unknown) => Option.map(inData(body), ({ data }) => data);
const modelsRows = (body: unknown) => Option.map(inModels(body), ({ models }) => models);

/** A format whose rows decode with `schema` and read as `read` says. */
const format = <S extends Schema.Decoder<unknown>>(
  rowsOf: ListFormat['rows'],
  schema: S,
  read: (row: S['Type']) => ListedModel,
): ListFormat => {
  const decode = Schema.decodeUnknownResult(schema);
  return { rows: rowsOf, model: (row) => Result.map(decode(row), read) };
};

const openAI = format(dataRows, OpenAIModel, ({ id }) => ({ id }));

const formats: Record<ProviderId, ListFormat> = {
  openai: openAI,
  deepseek: openAI,
  xai: openAI,
  cerebras: openAI,
  deepinfra: openAI,
  alibaba: openAI,
  moonshotai: openAI,
  minimax: openAI,
  baseten: openAI,
  zai: openAI,
  anthropic: format(dataRows, AnthropicModel, (m) => ({
    id: m.id,
    name: m.display_name,
    contextWindow: m.max_input_tokens,
  })),
  openrouter: format(dataRows, OpenRouterModel, (m) => ({
    id: m.id,
    name: m.name,
    contextWindow: m.context_length,
    tools: m.supported_parameters?.includes('tools'),
  })),
  gateway: format(dataRows, GatewayModel, (m) => ({
    id: m.id,
    name: m.name,
    type: m.type,
    contextWindow: m.context_window,
    tags: m.tags,
    efforts: m.reasoning_options?.flatMap((option) =>
      option.type === 'effort' ? (option.values ?? []) : [],
    ),
  })),
  groq: format(dataRows, GroqModel, (m) => ({ id: m.id, contextWindow: m.context_window })),
  mistral: format(dataRows, MistralModel, (m) => ({
    id: m.id,
    name: m.name,
    contextWindow: m.max_context_length,
    tools: m.capabilities?.function_calling,
  })),
  togetherai: format(bare, TogetherModel, (m) => ({
    id: m.id,
    name: m.display_name,
    type: m.type,
    contextWindow: m.context_length,
  })),
  fireworks: format(dataRows, FireworksModel, (m) => ({
    id: m.id,
    contextWindow: m.context_length,
    tools: m.supports_tools,
  })),
  cohere: format(modelsRows, CohereModel, (m) => ({
    id: m.name,
    contextWindow: m.context_length,
    tools: m.features?.includes('tools'),
  })),
  google: format(modelsRows, GoogleModel, (m) => ({
    id: m.name.replace(/^models\//, ''),
    name: m.displayName,
    contextWindow: m.inputTokenLimit,
    methods: m.supportedGenerationMethods,
  })),
  compatible: format(
    (body) =>
      Option.orElse(dataRows(body), () => Option.orElse(modelsRows(body), () => bare(body))),
    CompatibleModel,
    (m) => ({
      id: m.id,
      name: m.name,
      contextWindow: m.context_window ?? m.context_length ?? m.max_context_length,
      tools: m.supported_parameters?.includes('tools'),
    }),
  ),
};

const decodeDiscovered = Schema.decodeUnknownOption(discoveredConnectionModel);
const decodeContextWindow = Schema.decodeUnknownOption(contextWindow);
const isReasoningEffort = Schema.is(reasoningEffort);

const toolCallingChatProviders = new Set<ProviderId>([
  'xai',
  'groq',
  'cerebras',
  'togetherai',
  'deepinfra',
  'alibaba',
  'moonshotai',
  'minimax',
  'baseten',
  'zai',
]);
const nonChatModel =
  /embed|bge-|whisper|tts|speech|transcri|audio|orpheus|image|imagine|video|dall-e|flux|stable-diffusion|sdxl|guard|moderation|rerank|paraformer|cogview|cogvideo|wan\d|ocr|compound/i;

/**
 * Whether a discovered model accepts function tools: true or false when the
 * provider's model list, the pinned SDK catalog or what the provider serves
 * says so, otherwise undefined. Discovery only offers models marked true, so
 * every provider needs an answer here or its catalog shows nothing.
 */
function discoveredToolSupport(
  provider: ProviderId,
  m: ListedModel,
  officialEndpoint: boolean,
): boolean | undefined {
  if (m.tools !== undefined && m.tools !== null) {
    return m.tools;
  }
  if (provider === 'gateway' && m.tags?.includes('tool-use')) {
    return true;
  }
  // These official endpoints list only chat models, and all of them call tools.
  if (officialEndpoint && (provider === 'anthropic' || provider === 'deepseek')) {
    return true;
  }
  // Together tags each model with what it does; only chat models take tools.
  if (provider === 'togetherai' && officialEndpoint && m.type !== undefined && m.type !== null) {
    return m.type === 'chat';
  }
  // These lists say nothing about tools. Their chat models all call tools, so
  // only the speech, image, embedding and safety models listed beside them are
  // left out. A local server is the player's own choice of models.
  if ((officialEndpoint && toolCallingChatProviders.has(provider)) || provider === 'compatible') {
    return !nonChatModel.test(m.id);
  }
  return modelToolSupport(provider, m.id);
}

/** The display name a model list gives a model, when it is a usable one. */
const displayName = ({ name }: ListedModel) =>
  name !== undefined && name !== null && name.trim().length > 0 && name.trim().length <= 200
    ? name
    : undefined;

function discoveredModel(
  provider: ProviderId,
  m: ListedModel,
  officialEndpoint: boolean,
): Option.Option<DiscoveredConnectionModel> {
  if (provider === 'gateway' && m.type !== undefined && m.type !== null && m.type !== 'language') {
    return Option.none();
  }
  if (!m.id) {
    return Option.none();
  }
  if (provider === 'google' && m.methods && !m.methods.includes('generateContent')) {
    return Option.none();
  }
  const efforts = (m.efforts ?? []).filter(isReasoningEffort);
  return decodeDiscovered({
    id: m.id,
    name: displayName(m) ?? m.id,
    contextWindow: Option.getOrElse(decodeContextWindow(m.contextWindow), () =>
      modelContextWindow(provider, m.id),
    ),
    reasoningEfforts: efforts.length ? efforts : modelReasoningEfforts(provider, m.id),
    supportsTools: discoveredToolSupport(provider, m, officialEndpoint),
  });
}

/** A listed model discovery could not read, and why. */
export interface SkippedModel {
  readonly index: number;
  readonly error: string;
}

/** What a provider's model list offers. */
export interface Discovery {
  /** The models it offers, each once by id, in the order listed. */
  readonly models: DiscoveredConnectionModel[];
  /** The listed models that are not in the provider's format; the others still count. */
  readonly skipped: SkippedModel[];
}

/**
 * The models a provider's model list offers, read in that provider's own
 * format. A body that is not one is no list at all; a model in it that is
 * not is skipped. `officialEndpoint` says the list came from the provider's
 * own API rather than a proxy, which decides what some lists say about tools.
 */
export function discoveredModels(
  provider: ProviderId,
  body: unknown,
  officialEndpoint: boolean,
): Discovery {
  const { rows: rowsOf, model: modelOf } = formats[provider];
  const models = new Map<string, DiscoveredConnectionModel>();
  const skipped: SkippedModel[] = [];
  Option.getOrElse(rowsOf(body), () => []).forEach((row, index) => {
    const listed = modelOf(row);
    if (Result.isFailure(listed)) {
      skipped.push({ index, error: listed.failure.message });
      return;
    }
    const model = discoveredModel(provider, listed.success, officialEndpoint);
    if (Option.isSome(model)) models.set(model.value.id, model.value);
  });
  return { models: [...models.values()], skipped };
}
