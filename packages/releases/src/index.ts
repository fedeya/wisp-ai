// @effect-migrated
import { Marked } from 'marked';

export type ReleaseChannel = 'stable' | 'nightly';
export const stableVersion = /^\d+\.\d+\.\d+$/;
export const nightlyVersion = /^\d+\.\d+\.\d+-nightly\.\d+\.\d+$/;
declare const nightlyBrand: unique symbol;
/** A version string that has been checked to be a Nightly version. */
export type NightlyVersion = string & { readonly [nightlyBrand]: true };
export const isNightlyVersion = (version: string): version is NightlyVersion =>
  nightlyVersion.test(version);

/** The channel of a version, or `undefined` when it is neither Stable nor Nightly. */
export function releaseChannel(version: string): ReleaseChannel | undefined {
  if (stableVersion.test(version)) {
    return 'stable';
  }
  return nightlyVersion.test(version) ? 'nightly' : undefined;
}
/** The message for a version that has no release channel. */
export const unsupportedReleaseVersion = (version: string) =>
  `Unsupported release version: ${version}`;
/** Whether `candidate` is a later Nightly than `previous`. */
export function newerNightly(candidate: NightlyVersion, previous: NightlyVersion): boolean {
  const parts = (version: string) => version.replace('-nightly.', '.').split('.').map(Number);
  const next = parts(candidate),
    last = parts(previous);
  for (const [index, part] of next.entries()) {
    const previousPart = last[index];
    if (previousPart === undefined) {
      return false;
    }
    if (part !== previousPart) {
      return part > previousPart;
    }
  }
  return false;
}

function escape(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
function safeUrl(value: string) {
  if (!URL.canParse(value)) {
    return null;
  }
  const url = new URL(value);
  return url.protocol === 'https:' ? escape(url.href) : null;
}
// Both consumers render the same restricted Markdown. Raw HTML and executable URLs
// never reach the DOM; media should use absolute HTTPS URLs in release notes.
const markdown = new Marked({
  renderer: {
    html({ text }) {
      return escape(text);
    },
    link({ href, tokens }) {
      const text = this.parser.parseInline(tokens);
      const url = safeUrl(href);
      return url ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>` : text;
    },
    image({ href, text }) {
      const url = safeUrl(href);
      return url ? `<img src="${url}" alt="${escape(text)}" loading="lazy" />` : escape(text);
    },
  },
});
export function renderReleaseNotes(notes: string): string {
  return markdown.parse(notes, { async: false });
}
