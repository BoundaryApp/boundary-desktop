/** What `bun run catalog:publish` does, with its terminal, key and network passed in. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { parseCatalog } from '../../src/main/services/inference/confidential/catalog';
import type { ConfidentialCatalog } from '../../src/shared/types/confidential';
import { catalogChanges, changeLine, privateKeyPem, publicKeyOf, publishedBody, sealEnvelope, withdrawn } from './catalogPublishing';
import { readPublished } from './publishedCatalog';

/** The published file's name, which is also its asset name on the release. */
const FILE = 'confidential-catalog.json';
const CATALOG_DIR = 'resources/confidential';
const CATALOG = `${CATALOG_DIR}/dev-catalog.json`;
const DATE = /("publishedAt":\s*")[^"]*(")/;

export interface PublishOptions {
  /** Allows a published file that is missing or doesn't open. */
  first: boolean;
  spare: boolean;
  withdraw: string[];
  /** A folder that stands in for the release, for tests. The catalog's date isn't changed. */
  out: string | null;
  keyFile: string | null;
}

export interface PublishDeps {
  /** The published file, or null when there is none. */
  download(): Promise<Uint8Array | null>;
  upload(file: string): Promise<void>;
  confirm(question: string): Promise<boolean>;
  readKey(spare: boolean): Promise<string>;
  print(line: string): void;
  now(): number;
  /** Waits between two looks at the published file. */
  wait(): Promise<void>;
}

/** Looks at the published file after an upload, beyond the first: two minutes at 10 s each. */
const SERVED_RETRIES = 12;

/** Whether the release serves `bytes`. GitHub can serve the last file, or a 404, for a minute or so after an upload. */
async function served(bytes: Buffer, deps: PublishDeps): Promise<boolean> {
  for (let retries = 0; ; retries += 1) {
    const file = await deps.download().catch((): null => null);
    if (file !== null && bytes.equals(file)) return true;
    if (retries === SERVED_RETRIES) return false;
    if (retries === 0) deps.print('Uploaded. Waiting for GitHub to serve it, for up to two minutes.');
    await deps.wait();
  }
}

export function publishOptions(args: string[]): PublishOptions {
  const { values } = parseArgs({
    args,
    options: {
      first: { type: 'boolean', default: false },
      spare: { type: 'boolean', default: false },
      withdraw: { type: 'string', multiple: true, default: [] },
      out: { type: 'string' },
      'key-file': { type: 'string' },
    },
  });
  const [out, keyFile] = [values.out ?? null, values['key-file'] ?? null];
  if ((out === null) !== (keyFile === null)) throw new Error('--out and --key-file are for test runs and go together.');
  return { first: values.first, spare: values.spare, withdraw: values.withdraw, out, keyFile };
}

/** Throws when the catalog folder differs from the last commit in more than the catalog's date. */
function requireCommitted(root: string, text: string): void {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const changed = git('status', '--porcelain', '--untracked-files=all', '--', CATALOG_DIR).split('\n').filter(Boolean);
  if (changed.length === 0) return;
  const undated = (value: string): string => value.replace(DATE, '$1$2');
  const onlyDate = changed.length === 1 && changed[0].slice(3) === CATALOG && undated(git('show', `HEAD:${CATALOG}`)) === undated(text);
  if (!onlyDate) throw new Error(`${CATALOG_DIR} has uncommitted changes. Commit what you reviewed first.`);
}

function catalogOf(body: Buffer): ConfidentialCatalog {
  const parsed = parseCatalog(JSON.parse(body.toString('utf8')));
  if (parsed.ok === false) throw new Error(`The catalog can’t be read: ${parsed.error}.`);
  return parsed.catalog;
}

/**
 * Validates, shows, signs and uploads the catalog in `root`. The new date goes into the catalog
 * before the upload, so a run that stops after it leaves only a changed date, which the next run
 * allows. Throws with a message for the terminal when it refuses; nothing is uploaded then.
 */
export async function publishCatalog(root: string, options: PublishOptions, pinnedKeys: readonly string[], deps: PublishDeps): Promise<void> {
  const { out } = options;
  const testKey = options.keyFile === null ? null : privateKeyPem(readFileSync(options.keyFile, 'utf8'));
  const publicKeys = testKey === null ? pinnedKeys : [publicKeyOf(testKey)];
  if (publicKeys.length === 0) throw new Error('The app pins no catalog keys. Run bun run catalog:keys first.');

  const source = readFileSync(join(root, CATALOG), 'utf8');
  requireCommitted(root, source);
  const publishedAt = new Date(deps.now()).toISOString();
  const body = publishedBody(JSON.parse(source), publishedAt);

  const outFile = out === null ? null : join(out, FILE);
  const live = outFile === null ? await deps.download() : existsSync(outFile) ? readFileSync(outFile) : null;
  const previous = live === null ? 'missing' : readPublished(live, publicKeys);
  if (typeof previous === 'string') {
    if (!options.first) throw new Error(`The published catalog is ${previous}. Pass --first to publish without comparing.`);
    deps.print(`No published catalog to compare with (${previous}).`);
  } else if (Date.parse(previous.publishedAt) >= Date.parse(publishedAt)) {
    throw new Error(`The published catalog is dated ${previous.publishedAt}, not before now. Check this computer’s clock.`);
  }

  const next = catalogOf(body);
  if (typeof previous !== 'string') {
    const unnamed = withdrawn(previous, next).filter((id) => !options.withdraw.includes(id));
    if (unnamed.length > 0) {
      throw new Error(`This withdraws ${unnamed.join(', ')} from every app. Pass ${unnamed.map((id) => `--withdraw ${id}`).join(' ')} if you mean it.`);
    }
    const changes = catalogChanges(previous, next);
    deps.print(`Changes from the catalog published ${previous.publishedAt}:`);
    if (changes.length === 0) deps.print('Only the date.');
    for (const change of changes) deps.print(changeLine(change));
  } else {
    deps.print(`Providers: ${next.providers.map((provider) => `${provider.id} (level ${provider.level})`).join(', ')}.`);
  }
  if (!(await deps.confirm(`Sign and publish this catalog, dated ${publishedAt}?`))) throw new Error('Stopped. Nothing was published.');

  const envelope = sealEnvelope(body, testKey ?? privateKeyPem(await deps.readKey(options.spare)));
  const bytes = Buffer.from(envelope);
  if (typeof readPublished(bytes, publicKeys) === 'string') throw new Error('The app doesn’t pin that key. Nothing was published.');

  if (outFile !== null) {
    mkdirSync(out!, { recursive: true });
    writeFileSync(outFile, bytes);
    deps.print(`Wrote ${outFile}`);
    return;
  }

  writeFileSync(join(root, CATALOG), source.replace(DATE, `$1${publishedAt}$2`));
  const dir = mkdtempSync(join(tmpdir(), 'confidential-catalog-'));
  try {
    const path = join(dir, FILE);
    writeFileSync(path, bytes);
    await deps.upload(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!(await served(bytes, deps))) {
    throw new Error('The upload finished, but GitHub doesn’t serve the signed file yet. Wait a few minutes, then run the command again.');
  }
  deps.print(`Published the catalog dated ${publishedAt}. Commit its date:`);
  deps.print(`git commit ${CATALOG} -m "Date the published confidential catalog" -m "Issue: none"`);
}
