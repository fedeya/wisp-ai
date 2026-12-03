import { releaseChannel, type ReleaseChannel } from '@wisp/releases';
import { site } from './site.ts';
import { RELEASE_CACHE_TAG } from './release-cache.ts';

export type PublishedRelease = {
  version: string;
  channel: ReleaseChannel;
  title: string;
  notes: string;
  date: string;
  url: string;
  download: string;
  downloads: { label: string; url: string }[];
};
type GitHubAsset = { name: string; browser_download_url: string };
/** The fields Wisp reads from GitHub's release JSON; drafts have no `published_at`. */
type GitHubRelease = {
  tag_name: string;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  assets: GitHubAsset[];
};
function isGitHubAsset(value: unknown): value is GitHubAsset {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string' &&
    'browser_download_url' in value &&
    typeof value.browser_download_url === 'string'
  );
}
function isGitHubRelease(value: unknown): value is GitHubRelease {
  return (
    typeof value === 'object' &&
    value !== null &&
    'tag_name' in value &&
    typeof value.tag_name === 'string' &&
    'body' in value &&
    (value.body === null || typeof value.body === 'string') &&
    'draft' in value &&
    typeof value.draft === 'boolean' &&
    'prerelease' in value &&
    typeof value.prerelease === 'boolean' &&
    'published_at' in value &&
    (value.published_at === null || typeof value.published_at === 'string') &&
    'assets' in value &&
    isList(value.assets) &&
    value.assets.every(isGitHubAsset)
  );
}
function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}
/** A release from GitHub's JSON, or `null` when it is not a published Wisp release. */
export function publishedRelease(value: unknown): PublishedRelease | null {
  try {
    if (
      !isGitHubRelease(value) ||
      value.draft ||
      !value.published_at ||
      Number.isNaN(Date.parse(value.published_at)) ||
      !value.tag_name.startsWith('v')
    ) {
      return null;
    }
    const version = value.tag_name.slice(1);
    const channel = releaseChannel(version);
    if (channel === undefined || value.prerelease !== (channel === 'nightly')) {
      return null;
    }
    const filename = `WispAI-${version}-windows-x64-setup.exe`;
    const download = `${site.repository}/releases/download/v${version}/${filename}`;
    if (
      !value.assets.some(
        (asset) => asset.name === filename && asset.browser_download_url === download,
      ) ||
      !value.assets.some((asset) => asset.name === 'latest.json')
    ) {
      return null;
    }
    return {
      version,
      channel,
      title: `v${version}`,
      notes: value.body || '',
      date: value.published_at,
      url: `${site.repository}/releases/tag/v${version}`,
      download,
      downloads: [{ label: 'Windows (x64)', url: download }],
    };
  } catch {
    return null;
  }
}
async function github(path: string) {
  const options = {
    headers: {
      Accept: 'application/vnd.github+json',
      ...(process.env.GITHUB_RELEASES_TOKEN
        ? { Authorization: `Bearer ${process.env.GITHUB_RELEASES_TOKEN}` }
        : {}),
    },
    next: { revalidate: 300, tags: [RELEASE_CACHE_TAG] },
    signal: AbortSignal.timeout(8000),
  };
  return fetch(`https://api.github.com/repos/fedeya/wisp-ai/releases${path}`, options);
}
export async function getReleaseHistory(channel: ReleaseChannel, page = 1) {
  try {
    const pageSize = 10;
    const start = (Math.max(1, page) - 1) * pageSize;
    const releases: PublishedRelease[] = [];
    let cursor = 1;
    let raw: unknown[];
    // Filter before paginating: nightly builds must not crowd stable releases out
    // of a page. Fetch one extra matching release to know whether Older is useful.
    do {
      const response = await github(`?per_page=100&page=${cursor}`);
      if (!response.ok) {
        throw Error(`GitHub returned ${response.status}`);
      }
      const body: unknown = await response.json();
      if (!isList(body)) {
        throw Error('GitHub returned no release list');
      }
      raw = body;
      releases.push(
        ...raw
          .map(publishedRelease)
          .filter(
            (release): release is PublishedRelease =>
              release !== null && release.channel === channel,
          ),
      );
      cursor++;
    } while (releases.length <= start + pageSize && raw.length === 100);
    return {
      releases: releases.slice(start, start + pageSize),
      more: releases.length > start + pageSize,
      nextPage: page + 1,
      unavailable: false,
    };
  } catch {
    return { releases: [], more: false, nextPage: page + 1, unavailable: true };
  }
}
export async function getPublishedRelease(version: string) {
  if (releaseChannel(version) === undefined) {
    return null;
  }
  const response = await github(`/tags/v${version}`);
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw Error('Release history is temporarily unavailable.');
  }
  return publishedRelease(await response.json());
}
