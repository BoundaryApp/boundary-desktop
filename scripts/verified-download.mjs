import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** GitHub can regenerate a source zip with different bytes, so a match is only trusted for this long. */
export const RECHECK_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** When this URL last matched this checksum, or null. The name covers both, so a new pin has no record. */
function readMatch(file) {
  try {
    const { matchedAt } = JSON.parse(readFileSync(file, 'utf8'));
    return Number.isFinite(matchedAt) ? matchedAt : null;
  } catch {
    return null;
  }
}

function writeMatch(cacheDir, file, record) {
  try {
    mkdirSync(cacheDir, { recursive: true });
    const partial = `${file}.${process.pid}`;
    writeFileSync(partial, `${JSON.stringify(record)}\n`);
    renameSync(partial, file);
  } catch {
    // Without a record the next run downloads again.
  }
}

/**
 * Checks that `url` serves bytes with the `expected` SHA-256. A match is recorded in `cacheDir`
 * (null for no cache) and answers for RECHECK_AFTER_MS without a download. After that, an older
 * match still passes when the server can't be reached, answers 429 or fails with a 5xx. A
 * different checksum or any other status always fails.
 */
export async function verifyDownload({ url, expected, cacheDir, fetchUrl = fetch, now = Date.now() }) {
  const file = cacheDir && join(cacheDir, `${sha256(`${url}\n${expected}`)}.json`);
  const matchedAt = file ? readMatch(file) : null;
  if (matchedAt !== null && matchedAt <= now && now - matchedAt < RECHECK_AFTER_MS) {
    return { ok: true, source: 'record', matchedAt };
  }

  const unreachable = (reason) =>
    matchedAt === null ? { ok: false, reason } : { ok: true, source: 'old-record', matchedAt, reason };
  let body;
  try {
    const response = await fetchUrl(url);
    if (!response.ok) {
      const reason = `${url} answered ${response.status}`;
      return response.status === 429 || response.status >= 500 ? unreachable(reason) : { ok: false, reason };
    }
    body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    return unreachable(`${url} could not be downloaded: ${error.cause?.message || error.message}`);
  }

  const actual = sha256(body);
  if (actual !== expected) return { ok: false, reason: `${url}\n  pinned ${expected}\n  actual ${actual}` };
  if (file) writeMatch(cacheDir, file, { url, sha256: expected, matchedAt: now });
  return { ok: true, source: 'download', matchedAt: now };
}
