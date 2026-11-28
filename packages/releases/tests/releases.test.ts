import { expect, test } from 'vitest';

import {
  isNightlyVersion,
  newerNightly,
  releaseChannel,
  renderReleaseNotes,
  unsupportedReleaseVersion,
} from '../src/index.ts';

const nightly = (version: string) => {
  if (!isNightlyVersion(version)) {
    throw Error(`Not a nightly version: ${version}`);
  }
  return version;
};

test('shared Markdown supports rich notes without executing HTML or unsafe URLs', () => {
  const html = renderReleaseNotes(
    '# Hello\n\n- **Improved** updates\n\n![Preview](https://example.com/image.png)\n\n<script>alert(1)</script>\n\n[x](javascript:alert%281%29)\n\n![x](data:text/html,evil)',
  );
  expect(html).toContain('<strong>Improved</strong>');
  expect(html).toContain('<img src="https://example.com/image.png"');
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('href="javascript:');
  expect(html).not.toContain('src="data:');
});
test('links that do not parse or are not HTTPS render as plain text', () => {
  expect(renderReleaseNotes('[docs](not a url)')).not.toContain('<a');
  expect(renderReleaseNotes('[docs](http://example.com)')).not.toContain('<a');
  expect(renderReleaseNotes('[docs](https://example.com)')).toContain(
    'href="https://example.com/"',
  );
});
test('nightly comparisons order runs before attempts', () => {
  expect(newerNightly(nightly('0.1.1-nightly.10.1'), nightly('0.1.1-nightly.9.1'))).toBe(true);
  expect(newerNightly(nightly('0.1.1-nightly.9.2'), nightly('0.1.1-nightly.10.1'))).toBe(false);
});
test('versions outside Stable and Nightly have no release channel', () => {
  expect(releaseChannel('0.1.0')).toBe('stable');
  expect(releaseChannel('0.1.1-nightly.10.1')).toBe('nightly');
  expect(releaseChannel('1.0')).toBeUndefined();
  expect(releaseChannel('0.3.0-beta.1')).toBeUndefined();
  expect(unsupportedReleaseVersion('1.0')).toBe('Unsupported release version: 1.0');
});
test('only Nightly versions pass the Nightly guard', () => {
  expect(isNightlyVersion('0.1.1-nightly.10.1')).toBe(true);
  expect(isNightlyVersion('0.1.1')).toBe(false);
  expect(isNightlyVersion('nightly')).toBe(false);
});
