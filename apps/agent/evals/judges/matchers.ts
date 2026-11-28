import { Predicate } from 'effect';
import { expect } from 'vitest';

/** An asymmetric matcher, as `expect.objectContaining` and its siblings build it. */
export interface Matcher {
  asymmetricMatch(other: unknown): boolean;
}

/** A value a matcher can expect: plain data, with matchers nested anywhere in it. */
export type Expected =
  | Matcher
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly Expected[]
  | { readonly [key: string]: Expected };

const isMatcher = (value: unknown): value is Matcher =>
  Predicate.hasProperty(value, 'asymmetricMatch') && typeof value.asymmetricMatch === 'function';

// `expect`'s own matchers return `any`, which spreads through any expected value
// they nest in; these check what they built and name it.
function checked(built: unknown): Matcher {
  if (!isMatcher(built)) {
    throw Error('Expected an asymmetric matcher');
  }
  return built;
}

export const objectContaining = (fields: { readonly [key: string]: Expected }): Matcher =>
  checked(expect.objectContaining(fields));
export const arrayContaining = (items: unknown[]): Matcher =>
  checked(expect.arrayContaining(items));
export const stringMatching = (pattern: string | RegExp): Matcher =>
  checked(expect.stringMatching(pattern));
export const anyOf = (constructor: unknown): Matcher => checked(expect.any(constructor));
