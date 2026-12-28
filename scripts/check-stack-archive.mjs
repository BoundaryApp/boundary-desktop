/**
 * Downloads the pinned agent stack zip and the pinned release tarball, and compares each with
 * its pinned checksum (SOVEREIGN_AGENT_STACK_ARCHIVE_SHA256, SOVEREIGN_AGENT_STACK_RELEASE_SHA256).
 * A hash left behind by a pin change passes every offline check, then refuses the download on
 * every install and upgrade. The URLs come from the helpers the app downloads with. Run it with bun,
 * since node can't load the constants file's extensionless imports.
 *
 * A match is recorded in the git folder, which every worktree shares, and reused for a week
 * (verified-download.mjs). CI and `--fresh` always download.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import {
  SOVEREIGN_AGENT_STACK_ARCHIVE_SHA256,
  SOVEREIGN_AGENT_STACK_REF,
  SOVEREIGN_AGENT_STACK_RELEASE_SHA256,
  SOVEREIGN_AGENT_STACK_VERSION,
  sovereignAgentStackArchiveUrl,
  sovereignAgentStackReleaseUrl,
} from '../src/shared/assistantStackConstants.ts';
import { verifyDownload } from './verified-download.mjs';

function cacheFolder() {
  if (process.env.CI || process.argv.includes('--fresh')) return null;
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return join(gitDir.trim(), 'stack-archive-checks');
  } catch {
    return null;
  }
}

const cacheDir = cacheFolder();
const day = (time) => new Date(time).toISOString().slice(0, 10);

/** Returns how the match was established, for the closing line. */
async function check(url, expected) {
  const result = await verifyDownload({ url, expected, cacheDir });
  if (!result.ok) {
    console.error(`check-stack-archive: ${result.reason}`);
    process.exit(1);
  }
  if (result.source === 'old-record') {
    console.warn(`check-stack-archive: ${result.reason}\n  using the match from ${day(result.matchedAt)}`);
  }
  return result.source === 'download' ? 'downloaded' : `matched ${day(result.matchedAt)}`;
}

const archive = await check(sovereignAgentStackArchiveUrl(), SOVEREIGN_AGENT_STACK_ARCHIVE_SHA256);
const release = await check(sovereignAgentStackReleaseUrl(), SOVEREIGN_AGENT_STACK_RELEASE_SHA256);
console.log(
  `Stack archive (${SOVEREIGN_AGENT_STACK_REF.slice(0, 7)}, ${archive}) and release tarball (${SOVEREIGN_AGENT_STACK_VERSION}, ${release}) match their pinned checksums.`
);
