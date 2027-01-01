/**
 * What `bun run addon:certify` does, with Docker and the network passed in: resolves an add-on
 * version's image, tests whether it changes stored data in a way the stack's own version can't
 * read, and prints the draft entry for a channel file (docs/updates-plan.md decision 12).
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ADDON_IMAGES, versionOfTag, type ImageRef } from '../../src/main/services/addons/addonImages';
import { isUpdatableAddonId, type UpdatableAddonId } from '../../src/shared/types/addonUpdates';
import { errorText } from '../../src/shared/utils/errorText';
import { changeLine, changesBetween } from '../confidential/catalogPublishing';
import { missingPlatforms, publishedEntry, type ImageIndex } from './channelPublishing';

/** What an add-on's database looks like. */
export interface DataState {
  migrations: Record<string, unknown>[];
  /** The rows of `sqlite_master`. */
  schema: Record<string, unknown>[];
}

export interface CertifyDeps {
  /** Runs `docker` and returns its output. Rejects when it fails or takes longer than `timeoutMs`. */
  docker(args: string[], timeoutMs: number): Promise<string>;
  /** The rows a query gives on an SQLite file. */
  query(file: string, sql: string): Promise<Record<string, unknown>[]>;
  /** The image a stack release names for the add-on. */
  stackImage(id: UpdatableAddonId, stack: string): Promise<ImageRef & { ref: string }>;
  resolveIndex(repository: string, tag: string): Promise<ImageIndex>;
  print(line: string): void;
  /** Whether the person pressed Ctrl-C. */
  interrupted(): boolean;
}

interface CertifyOptions {
  id: UpdatableAddonId;
  version: string;
  stack: string;
}

export function certifyOptions(args: string[]): CertifyOptions {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { stack: { type: 'string' } } });
  const [id, version, ...more] = positionals;
  const { stack } = values;
  if (!isUpdatableAddonId(id) || !version || versionOfTag(version) !== version || more.length > 0 || !stack || !/^v\d+\.\d+\.\d+$/.test(stack)) {
    throw new Error('Usage: bun run addon:certify <add-on> <version> --stack <stack release>, such as n8n 2.50.16 --stack v0.3.25');
  }
  return { id, version, stack };
}

interface DataEvidence {
  before: DataState;
  /** After the new version has run on the same data. */
  after: DataState;
  /** What the old version exports before and after that. */
  workflowsBefore: unknown;
  workflowsAfter: unknown;
}

/** Whether the new version migrates data, and why. False only when nothing differs. */
export function dataVerdict({ before, after, workflowsBefore, workflowsAfter }: DataEvidence): { migrates: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (before.migrations.length === 0 || before.schema.length === 0) reasons.push('The old version’s database has no migrations or no tables to compare.');
  if (!Array.isArray(workflowsBefore) || workflowsBefore.length === 0) reasons.push('The old version exported no workflow to compare.');
  // By name, so an added row doesn't shift the rest.
  const keyed = (rows: Record<string, unknown>[]): Record<string, unknown> =>
    Object.fromEntries(rows.map((row) => [`${String(row.type ?? 'migration')} ${String(row.name)}`, row]));
  reasons.push(
    ...changesBetween(keyed(before.migrations), keyed(after.migrations)).map(changeLine),
    ...changesBetween(keyed(before.schema), keyed(after.schema)).map(changeLine)
  );
  if (JSON.stringify(workflowsBefore) !== JSON.stringify(workflowsAfter)) {
    reasons.push('The old version doesn’t export the same workflow after the new one has run.');
  }
  return { migrates: reasons.length > 0, reasons };
}

const PREFIX = 'boundary-certify-';
const MINUTE_MS = 60_000;
const N8N_HOME = '/home/node/.n8n';
/** Exported by the old version before and after the new one runs. Two names, so a second export that writes nothing is noticed. */
const EXPORTS = { before: 'certify-before.json', again: 'certify-again.json' };

/** Made up for the check. It has one node and never runs. */
const WORKFLOW = {
  id: 'boundaryCertify1',
  name: 'Certification',
  active: false,
  nodes: [
    { id: '00000000-0000-4000-8000-000000000001', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
  ],
  connections: {},
  settings: {},
};

/** n8n as the stack's `addons/n8n/compose.yml` runs it, without ports, a fixed name or its neighbours. */
function n8nCompose(image: string, keys: { encryption: string; jwt: string }): string {
  return JSON.stringify({
    services: {
      n8n: {
        image,
        environment: {
          DB_TYPE: 'sqlite',
          N8N_DIAGNOSTICS_ENABLED: 'false',
          N8N_PERSONALIZATION_ENABLED: 'false',
          N8N_ENCRYPTION_KEY: keys.encryption,
          N8N_USER_MANAGEMENT_JWT_SECRET: keys.jwt,
          N8N_DEFAULT_BINARY_DATA_MODE: 'filesystem',
          N8N_HOST: 'localhost',
          N8N_PORT: '5678',
          N8N_PROTOCOL: 'http',
        },
        volumes: [`n8n_storage:${N8N_HOME}`, './input:/certify:ro'],
        healthcheck: {
          test: ['CMD-SHELL', 'wget -qO- http://127.0.0.1:5678/healthz >/dev/null || exit 1'],
          interval: '15s',
          timeout: '5s',
          retries: 6,
          start_period: '60s',
        },
      },
    },
    volumes: { n8n_storage: {} },
  });
}

/**
 * Runs the old version, the new one and the old one again on one set of made-up data, in a Compose
 * project of its own with no published ports. Any failure counts as migrating. Removes the
 * project's containers, network and volume at the end; the pulled images stay.
 */
async function n8nDataCheck(oldRef: string, newRef: string, deps: CertifyDeps): Promise<boolean> {
  const names = async (...args: string[]): Promise<string[]> =>
    (await deps.docker(args, MINUTE_MS)).split('\n').filter((name) => name.startsWith(PREFIX));
  const others = [...(await names('ps', '--all', '--format', '{{.Names}}')), ...(await names('volume', 'ls', '--format', '{{.Name}}'))];
  if (others.length > 0) {
    throw new Error(`Another check is running, or was cut short: ${others.join(', ')}. Wait for it, or remove its containers and volumes first.`);
  }

  const project = `${PREFIX}${randomBytes(4).toString('hex')}`;
  const dir = mkdtempSync(join(tmpdir(), `${project}-`));
  const composeFile = join(dir, 'compose.yml');
  const keys = { encryption: randomBytes(16).toString('hex'), jwt: randomBytes(16).toString('hex') };
  const step = async (args: string[], timeoutMs: number): Promise<void> => {
    if (deps.interrupted()) throw new Error('Stopped.');
    await deps.docker(args, timeoutMs);
  };
  const compose = (args: string[], timeoutMs = 3 * MINUTE_MS): Promise<void> => step(['compose', '-p', project, '-f', composeFile, ...args], timeoutMs);
  const useImage = (ref: string): void => writeFileSync(composeFile, n8nCompose(ref, keys));
  /** Starts n8n on the data there is, waits until it is healthy, and stops it. */
  const startAndStop = async (ref: string): Promise<void> => {
    useImage(ref);
    deps.print(`Starting ${ref}`);
    await compose(['up', '--detach', '--wait', '--wait-timeout', '300', 'n8n'], 6 * MINUTE_MS);
    await compose(['stop', '--timeout', '60', 'n8n']);
  };
  const cli = (...args: string[]): Promise<void> => compose(['run', '--rm', '-T', '--no-deps', 'n8n', ...args]);
  const exportWorkflows = (file: string): Promise<void> => cli('export:workflow', '--all', `--output=${N8N_HOME}/${file}`);
  /** Copies n8n's stopped data folder out. */
  const copyOut = async (name: string): Promise<string> => {
    const copy = join(dir, name);
    mkdirSync(copy);
    await step(['cp', `${project}-n8n-1:${N8N_HOME}/.`, copy], 3 * MINUTE_MS);
    return copy;
  };
  const stateOf = async (copy: string): Promise<DataState> => {
    const database = join(copy, 'database.sqlite');
    return {
      migrations: await deps.query(database, 'SELECT id, timestamp, name FROM migrations ORDER BY id'),
      schema: await deps.query(database, 'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name'),
    };
  };
  const workflowsIn = (copy: string, file: string): unknown => JSON.parse(readFileSync(join(copy, file), 'utf8'));

  let verdict: { migrates: boolean; reasons: string[] };
  useImage(oldRef);
  try {
    mkdirSync(join(dir, 'input'));
    writeFileSync(join(dir, 'input', 'workflow.json'), JSON.stringify([WORKFLOW]));
    for (const ref of [oldRef, newRef]) {
      deps.print(`Pulling ${ref}`);
      await step(['pull', '--quiet', ref], 20 * MINUTE_MS);
    }
    await cli('import:workflow', '--input=/certify/workflow.json');
    await startAndStop(oldRef);
    await exportWorkflows(EXPORTS.before);
    const before = await copyOut('before');
    await startAndStop(newRef);
    const after = await copyOut('after');
    await startAndStop(oldRef);
    await exportWorkflows(EXPORTS.again);
    const again = await copyOut('again');
    const evidence = { before: await stateOf(before), after: await stateOf(after) };
    deps.print(`Migrations: ${evidence.before.migrations.length} before, ${evidence.after.migrations.length} after.`);
    verdict = dataVerdict({ ...evidence, workflowsBefore: workflowsIn(before, EXPORTS.before), workflowsAfter: workflowsIn(again, EXPORTS.again) });
  } catch (error) {
    verdict = { migrates: true, reasons: [`The check didn’t finish: ${errorText(error)}`] };
  } finally {
    try {
      await deps.docker(['compose', '-p', project, '-f', composeFile, 'down', '--volumes', '--remove-orphans', '--timeout', '10'], 3 * MINUTE_MS);
    } catch {
      // eslint-disable-next-line no-unsafe-finally -- what is left matters more than the check's result
      throw new Error(`The check’s containers and volume weren’t removed. Remove them with:\ndocker compose -p ${project} down --volumes`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (deps.interrupted()) throw new Error('Stopped. The check’s containers and volume were removed.');
  for (const reason of verdict.reasons) deps.print(reason);
  return verdict.migrates;
}

/** Returns and prints the draft entry. Its empty `summary` is for a person to write; publishing refuses it until then. */
export async function certify({ id, version, stack }: CertifyOptions, deps: CertifyDeps): Promise<Record<string, unknown>> {
  const current = await deps.stackImage(id, stack);
  const tag = `${current.tag?.startsWith('v') ? 'v' : ''}${version}`;
  const index = await deps.resolveIndex(current.repository, tag);
  const missing = missingPlatforms(index);
  if (missing.length > 0) throw new Error(`${current.repository}:${tag} has no ${missing.join(' or ')}.`);
  const ref = `${current.repository}:${tag}@${index.digest}`;
  deps.print(`The stack at ${stack} runs ${current.ref}. Checking ${ref}`);

  let migrates = true;
  if (id === 'n8n') migrates = await n8nDataCheck(current.ref, ref, deps);
  else deps.print(`no data check for ${id}`);

  const entry = publishedEntry({ id, version, key: ADDON_IMAGES[id].key, ref, stack: [stack], migrates, summary: [], notes: null });
  deps.print(`migrates: ${migrates}. The draft entry, without its summary and notes:`);
  deps.print(JSON.stringify(entry, null, 2));
  return entry;
}
