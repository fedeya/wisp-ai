import { assert, expect } from '@effect/vitest';
import { Predicate } from 'effect';

/** The value, failing the test when it is missing; narrows what `!` would only assert. */
export function defined<T>(value: T | null | undefined, message = 'Expected a value'): T {
  assert(value !== null && value !== undefined, message);
  return value;
}

/** The first of the items, failing the test when there are none. */
export function first<T>(items: readonly T[] | null | undefined): T {
  return defined(items?.[0], 'Expected a first item');
}

/** An asymmetric matcher, as `expect.objectContaining` and its siblings build it. */
export interface Matcher {
  asymmetricMatch(other: unknown): boolean;
}

const isMatcher = (value: unknown): value is Matcher =>
  Predicate.hasProperty(value, 'asymmetricMatch') && Predicate.isFunction(value.asymmetricMatch);

// `expect`'s own matchers return `any`, which switches off type checks in any
// expected value they nest in; these check what they built and name it.
function checked(built: unknown): Matcher {
  assert(isMatcher(built), 'Expected an asymmetric matcher');
  return built;
}

/** Vitest's asymmetric matchers, typed as `Matcher` instead of `any`. */
export const match = {
  any: (type: unknown): Matcher => checked(expect.any(type)),
  anything: (): Matcher => checked(expect.anything()),
  objectContaining: <T extends Record<string, unknown>>(fields: T): Matcher =>
    checked(expect.objectContaining<unknown>(fields)),
  stringContaining: (text: string): Matcher => checked(expect.stringContaining(text)),
  stringMatching: (pattern: string | RegExp): Matcher => checked(expect.stringMatching(pattern)),
};
