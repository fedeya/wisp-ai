import { site } from './site.ts';
import { RELEASE_CACHE_TAG } from './release-cache.ts';

/** The fields Wisp reads from the updater's `latest.json`. */
type ReleaseManifest = { version: string; platforms: { 'windows-x86_64': { url: string } } };
function isReleaseManifest(value: unknown): value is ReleaseManifest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    typeof value.version === 'string' &&
    'platforms' in value &&
    typeof value.platforms === 'object' &&
    value.platforms !== null &&
    'windows-x86_64' in value.platforms &&
    typeof value.platforms['windows-x86_64'] === 'object' &&
    value.platforms['windows-x86_64'] !== null &&
    'url' in value.platforms['windows-x86_64'] &&
    typeof value.platforms['windows-x86_64'].url === 'string'
  );
}

export async function getLatestRelease(): Promise<{ version: string; download: string } | null> {
  try {
    const options = {
      next: { revalidate: 300, tags: [RELEASE_CACHE_TAG] },
      signal: AbortSignal.timeout(5000),
    };
    const response = await fetch(
      `${site.repository}/releases/latest/download/latest.json`,
      options,
    );
    if (!response.ok) {
      throw new Error(`Release manifest returned ${response.status}`);
    }
    const manifest: unknown = await response.json();
    if (!isReleaseManifest(manifest)) {
      throw new Error('Release manifest is missing a valid Windows installer');
    }
    const version = manifest.version;
    const download = manifest.platforms['windows-x86_64'].url;
    if (
      !/^\d+\.\d+\.\d+$/.test(version) ||
      download !==
        `${site.repository}/releases/download/v${version}/WispAI-${version}-windows-x64-setup.exe`
    ) {
      throw new Error('Release manifest is missing a valid Windows installer');
    }
    return { version, download };
  } catch (error) {
    console.error('Unable to load the latest Wisp release:', error);
    return null;
  }
}
