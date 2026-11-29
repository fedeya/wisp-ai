import { assert } from '@effect/vitest';

/** The value, failing the test when it is missing; narrows what `!` would only assert. */
export function defined<T>(value: T | null | undefined, message = 'Expected a value'): T {
  assert(value !== null && value !== undefined, message);
  return value;
}

/** The first of the items, failing the test when there are none. */
export function first<T>(items: readonly T[] | null | undefined): T {
  return defined(items?.[0], 'Expected a first item');
}
