/**
 * Downloads the pinned agent stack zip and the pinned release tarball, and compares each with
 * its pinned checksum (SOVEREIGN_AGENT_STACK_ARCHIVE_SHA256, SOVEREIGN_AGENT_STACK_RELEASE_SHA256).
 * A hash left behind by a pin change passes every offline check, then refuses the download on
 * every install and upgrade.
 *
 * A match is recorded in the git folder, which every worktree shares, and reused for a week
 * (verified-download.mjs). CI and `--fresh` always download.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDownload } from './verified-download.mjs';

const constantsPath = join(
  dirname(fileURLToPath(import.meta.url)),
  '../src/shared/assistantStackConstants.ts'
);
const constants = readFileSync(constantsPath, 'utf8');

function constant(name) {
  const match = constants.match(new RegExp(`${name}\\s*=\\s*'([^']+)'`));
  if (!match) {
    console.error(`check-stack-archive: ${name} not found in ${constantsPath}`);
    process.exit(1);
  }
  return match[1];
}

function cacheFolder() {
  if (process.env.CI || process.argv.includes('--fresh')) return null;
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: dirname(constantsPath),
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

const ref = constant('SOVEREIGN_AGENT_STACK_REF');
const version = constant('SOVEREIGN_AGENT_STACK_VERSION');
const repo = 'https://github.com/kaxline/sovereign-agent-stack';
const archive = await check(`${repo}/archive/${ref}.zip`, constant('SOVEREIGN_AGENT_STACK_ARCHIVE_SHA256'));
const release = await check(
  `${repo}/releases/download/${version}/sovereign-agent-stack-${version}.tar.gz`,
  constant('SOVEREIGN_AGENT_STACK_RELEASE_SHA256')
);
console.log(
  `Stack archive (${ref.slice(0, 7)}, ${archive}) and release tarball (${version}, ${release}) match their pinned checksums.`
);
