// @effect-migrated
/**
 * Why a model request failed, as a fixed category.
 * Taken from the provider's HTTP status or the kind of error the proxy threw,
 * never from the provider's message.
 */
export const modelFailureKinds = [
  'bad_request',
  'auth',
  'not_found',
  'rate_limited',
  'provider_error',
  'http_other',
  'network',
  'timeout',
  'wisp_rejected',
] as const;
export type ModelFailureKind = (typeof modelFailureKinds)[number];
