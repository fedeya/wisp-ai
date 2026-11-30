// @effect-migrated
import { Result, Schema } from 'effect';
import type { AccountModel } from '#/session';

export interface ChatModel {
  model: string;
  effort: string;
}

/** The model or effort a chat asked for is not one the player's providers offer. */
export class ModelChoiceRejected extends Schema.TaggedError<ModelChoiceRejected>()(
  'ModelChoiceRejected',
  { message: Schema.String },
) {}

const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export interface AccountModelInput {
  slug: string;
  display_name?: string;
  supported_reasoning_levels?: { effort?: string }[];
  default_reasoning_level?: string;
  context_window?: number;
}
export function accountModel(input: AccountModelInput): AccountModel {
  const supported = (input.supported_reasoning_levels || [])
    .map((level) => level.effort)
    .filter((effort): effort is string => typeof effort === 'string' && efforts.has(effort));
  const contextWindow = input.context_window;
  return {
    slug: input.slug,
    displayName: input.display_name || input.slug,
    efforts: [...new Set(supported)],
    defaultEffort:
      input.default_reasoning_level && supported.includes(input.default_reasoning_level)
        ? input.default_reasoning_level
        : supported[0],
    contextWindow:
      contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
        ? contextWindow
        : undefined,
  };
}

const unsupportedEffort = new ModelChoiceRejected({
  message: 'Choose a supported effort for this model.',
});

/** The model and effort a chat runs on, if the catalog offers them. */
export function chooseChatModel(
  models: readonly AccountModel[],
  model: string,
  effort?: string,
): Result.Result<ChatModel, ModelChoiceRejected> {
  const entry = models.find((entry) => entry.slug === model);
  if (!entry) {
    return Result.fail(
      new ModelChoiceRejected({
        message: 'This model is not available. Choose a connected provider in Wisp > Connections.',
      }),
    );
  }
  const chosen =
    effort ??
    (entry.defaultEffort === 'provider-default'
      ? 'provider-default'
      : entry.efforts.includes('medium')
        ? 'medium'
        : entry.defaultEffort) ??
    'provider-default';
  if (chosen !== 'provider-default' && !entry.efforts.includes(chosen)) {
    return Result.fail(unsupportedEffort);
  }
  if (
    chosen === 'provider-default' &&
    entry.efforts.length &&
    !entry.efforts.includes('provider-default')
  ) {
    return Result.fail(unsupportedEffort);
  }
  return Result.succeed({ model, effort: chosen });
}
/**
 * The model for new chats: the saved choice while the catalog offers it, else
 * the first model the player's providers offer (ChatGPT first, then API
 * connections). An empty catalog says nothing yet, so the saved choice stands.
 * Returns '' when nothing is saved and nothing is available.
 */
export function resolveDefaultModel(
  saved: string | undefined,
  models: readonly AccountModel[],
): string {
  const [first] = models;
  if (!first || models.some((m) => m.slug === saved)) return saved || '';
  return first.slug;
}
