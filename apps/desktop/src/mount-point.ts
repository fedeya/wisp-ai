import { Option } from 'effect';

/** The element the app renders into, which the desktop and updater pages both declare. */
export function mountPoint(): HTMLElement {
  return Option.fromNullishOr(document.getElementById('app')).pipe(
    Option.getOrThrowWith(() => new Error('The page has no #app element to render into.')),
  );
}
