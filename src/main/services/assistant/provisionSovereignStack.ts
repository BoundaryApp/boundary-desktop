import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { createWriteStream } from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import {
  BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE,
  SOVEREIGN_AGENT_STACK_ARCHIVE_SHA256,
  SOVEREIGN_AGENT_STACK_GITHUB_URL,
  SOVEREIGN_AGENT_STACK_REF,
  sovereignAgentStackArchiveUrl,
} from '../../../shared/assistantStackConstants';
import {
  resolveAssistantProjectRoot,
  resolveAssistantStackHome,
  resolveProvisionMarkerPath,
} from './assistantPaths';
import {
  recoverInterruptedProjectSwap,
  swapProjectTreePreservingData,
} from './projectTreeSwap';
import { backupStackDataBeforeUpgrade } from './stackDataBackup';
import { stackVersionForRef } from './stackUpgradeHooks';
import {
  TWENTY_CRM_INIT_NEED,
  type LocalStackUpgradeResult,
} from '../../../shared/types/assistantStack';
import { persistDebugLog } from '../../persistDebugLog';
import { writeFileAtomic, writeFileAtomicSync } from '../../fsAtomic';
import { requireStackCapability } from '../stackHost/capabilities';
import { parseNeedsUser, parseNotices } from '../stackHost/jsonLine';
import { errorText } from '../../../shared/utils/errorText';

const execFileAsync = promisify(execFile);

/**
 * The command that unpacks the stack archive. Windows has no `unzip`; its own `tar.exe` (bsdtar,
 * in System32 since Windows 10 1803) reads zip files. It's named by full path because Git Bash's
 * GNU tar, which can't, may come first on `Path`.
 */
export function zipExtractCommand(
  zipPath: string,
  extractDir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { file: string; args: string[] } {
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
    return {
      file: path.win32.join(systemRoot, 'System32', 'tar.exe'),
      args: ['-xf', zipPath, '-C', extractDir],
    };
  }
  return { file: 'unzip', args: ['-q', '-o', zipPath, '-d', extractDir] };
}

export interface AssistantStackProvisionMarker {
  projectRef: string;
  hostSetupComplete: boolean;
  provisionedAt?: string;
  hostSetupAt?: string;
  /** The tree whose locally built images (llm-proxy, the worker, …) were last built. */
  imagesBuiltRef?: string;
  /** The release `projectRef` points at (`v0.3.18`), when Boundary knows it. */
  projectVersion?: string;
  /**
   * Set by a pin move until the stack's upgrade hooks have run: the tree it moved from. `version`
   * is null when Boundary can't tell which release that tree was.
   */
  upgradeFrom?: { ref: string; version: string | null };
  /** The next `up` runs both Hermes bootstraps in full, as an upgrade hook's `reload_hermes` asks. */
  hermesBootstrapForce?: boolean;
}

/** Marker fields a write keeps unless `partial` names them; naming one as undefined clears it. */
const KEPT_UNLESS_NAMED = ['projectVersion', 'upgradeFrom', 'hermesBootstrapForce'] as const;

export type ProvisionProgressCallback = (message: string) => void;

function looksLikeProjectRoot(candidate: string): boolean {
  return fs.existsSync(path.join(candidate, BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE));
}

/**
 * Logs a marker that is there but can't be used, which otherwise looks like a first install and
 * drops the upgrade hooks it owed. Never its content.
 */
function logUnusableMarker(reason: 'not_json' | 'no_project_ref' | 'unreadable', bytes: number | null): null {
  persistDebugLog('assistant-stack', 'provision marker unusable', { reason, bytes });
  return null;
}

/** The marker, or null when there is none or it can't be used. */
export function readProvisionMarker(): AssistantStackProvisionMarker | null {
  const markerPath = resolveProvisionMarkerPath();
  if (!fs.existsSync(markerPath)) {
    return null;
  }
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
    const parsed = JSON.parse(raw) as AssistantStackProvisionMarker;
    if (!parsed || typeof parsed.projectRef !== 'string') {
      return logUnusableMarker('no_project_ref', Buffer.byteLength(raw));
    }
    return {
      projectRef: parsed.projectRef,
      hostSetupComplete: Boolean(parsed.hostSetupComplete),
      provisionedAt: parsed.provisionedAt,
      hostSetupAt: parsed.hostSetupAt,
      ...(typeof parsed.imagesBuiltRef === 'string'
        ? { imagesBuiltRef: parsed.imagesBuiltRef }
        : {}),
      ...(typeof parsed.projectVersion === 'string' ? { projectVersion: parsed.projectVersion } : {}),
      ...(parsed.upgradeFrom && typeof parsed.upgradeFrom.ref === 'string'
        ? {
            upgradeFrom: {
              ref: parsed.upgradeFrom.ref,
              version: typeof parsed.upgradeFrom.version === 'string' ? parsed.upgradeFrom.version : null,
            },
          }
        : {}),
      ...(parsed.hermesBootstrapForce === true ? { hermesBootstrapForce: true } : {}),
    };
  } catch {
    return raw === null ? logUnusableMarker('unreadable', null) : logUnusableMarker('not_json', Buffer.byteLength(raw));
  }
}

export async function writeProvisionMarker(
  partial: Partial<AssistantStackProvisionMarker> & { projectRef: string }
): Promise<void> {
  const home = resolveAssistantStackHome();
  await fs.promises.mkdir(home, { recursive: true });
  const existing = readProvisionMarker();
  const hostSetupComplete = partial.hostSetupComplete ?? existing?.hostSetupComplete ?? false;
  const next: AssistantStackProvisionMarker = {
    projectRef: partial.projectRef,
    hostSetupComplete,
    provisionedAt:
      partial.provisionedAt !== undefined ? partial.provisionedAt : existing?.provisionedAt,
    hostSetupAt: hostSetupComplete
      ? partial.hostSetupAt !== undefined
        ? partial.hostSetupAt
        : existing?.hostSetupAt
      : undefined,
    ...((partial.imagesBuiltRef ?? existing?.imagesBuiltRef)
      ? { imagesBuiltRef: partial.imagesBuiltRef ?? existing?.imagesBuiltRef }
      : {}),
  };
  for (const key of KEPT_UNLESS_NAMED) {
    const value = key in partial ? partial[key] : existing?.[key];
    if (value !== undefined) Object.assign(next, { [key]: value });
  }
  await writeFileAtomic(resolveProvisionMarkerPath(), `${JSON.stringify(next, null, 2)}\n`, { keepMode: true });
}

/**
 * Compose builds a service's image only when it is missing, so after a pin change the
 * stack's locally built images (llm-proxy and others) would keep the old code. True until
 * images have been built from the current tree.
 */
export function needsImageBuild(): boolean {
  const marker = readProvisionMarker();
  return Boolean(marker) && marker.imagesBuiltRef !== marker.projectRef;
}

export async function markImagesBuilt(): Promise<void> {
  const marker = readProvisionMarker();
  if (!marker) return;
  await writeProvisionMarker({ projectRef: marker.projectRef, imagesBuiltRef: marker.projectRef });
}

/** The release of the stack tree on this computer, or null when there is none or it isn't known. */
export function installedStackVersion(): string | null {
  const marker = readProvisionMarker();
  return marker ? (marker.projectVersion ?? stackVersionForRef(marker.projectRef)) : null;
}

/** The tree a pin move left the upgrade hooks to run for, or null when none are owed. */
export function pendingStackUpgrade(): { from: { ref: string; version: string | null }; to: { ref: string; version: string | null } } | null {
  const marker = readProvisionMarker();
  if (!marker?.upgradeFrom) return null;
  return {
    from: marker.upgradeFrom,
    to: { ref: marker.projectRef, version: marker.projectVersion ?? stackVersionForRef(marker.projectRef) },
  };
}

/** The hooks are done (or can't run): clear the pending move, and keep any bootstrap request. */
export async function finishStackUpgrade(options: { hermesBootstrapForce: boolean }): Promise<void> {
  const marker = readProvisionMarker();
  if (!marker) return;
  await writeProvisionMarker({
    projectRef: marker.projectRef,
    upgradeFrom: undefined,
    ...(options.hermesBootstrapForce ? { hermesBootstrapForce: true } : {}),
  });
}

export function needsHermesBootstrapForce(): boolean {
  return Boolean(readProvisionMarker()?.hermesBootstrapForce);
}

export async function clearHermesBootstrapForce(): Promise<void> {
  const marker = readProvisionMarker();
  if (!marker?.hermesBootstrapForce) return;
  await writeProvisionMarker({ projectRef: marker.projectRef, hermesBootstrapForce: undefined });
}

export function isHostSetupComplete(): boolean {
  return Boolean(readProvisionMarker()?.hostSetupComplete);
}

export async function markHostSetupComplete(): Promise<void> {
  const marker = readProvisionMarker();
  const projectRef = marker?.projectRef ?? SOVEREIGN_AGENT_STACK_REF;
  await writeProvisionMarker({
    projectRef,
    hostSetupComplete: true,
    hostSetupAt: new Date().toISOString(),
    provisionedAt: marker?.provisionedAt ?? new Date().toISOString(),
  });
}

function resolveUpgradeJournalPath(): string {
  return path.join(resolveAssistantStackHome(), '.upgrade.json');
}

/** What the upgrade hooks of the last pin move left for the user (stackUpgradeHooks.ts). */
function resolveUpgradeResultPath(): string {
  return path.join(resolveAssistantStackHome(), '.upgrade-result.json');
}

export function writeStackUpgradeResult(result: LocalStackUpgradeResult): void {
  fs.mkdirSync(resolveAssistantStackHome(), { recursive: true });
  writeFileAtomicSync(resolveUpgradeResultPath(), `${JSON.stringify(result, null, 2)}\n`, { keepMode: true });
}

/**
 * A kept entry's id. Results saved before Boundary kept ids have none; the only entry a hook has
 * reported so far is v0.3.18's Twenty one, which names `make crm-init`.
 */
function upgradeNeedId(n: Record<string, unknown>, message: string): string {
  if (typeof n.id === 'string') return n.id;
  return message.includes('make crm-init') ? TWENTY_CRM_INIT_NEED : '';
}

/** The kept result, or null when there is none or it doesn't parse. */
export function readStackUpgradeResult(): LocalStackUpgradeResult | null {
  try {
    const raw = JSON.parse(fs.readFileSync(resolveUpgradeResultPath(), 'utf8')) as Record<string, unknown> | null;
    if (!raw || typeof raw.from !== 'string' || typeof raw.to !== 'string') return null;
    return {
      from: raw.from,
      to: raw.to,
      at: typeof raw.at === 'string' ? raw.at : '',
      needsUser: parseNeedsUser(raw.needsUser, upgradeNeedId),
      notices: parseNotices(raw.notices),
    };
  } catch {
    return null;
  }
}

/**
 * Drops the `needs_user` entries with this id from the kept result once Boundary has done them.
 * Clears the result when nothing is left in it. Resolves with what is kept.
 */
export function removeStackUpgradeNeed(id: string): LocalStackUpgradeResult | null {
  const result = readStackUpgradeResult();
  if (!result) return null;
  const next = { ...result, needsUser: result.needsUser.filter((n) => n.id !== id) };
  if (next.needsUser.length === 0 && next.notices.length === 0) {
    clearStackUpgradeResult();
    return null;
  }
  writeStackUpgradeResult(next);
  return next;
}

export function clearStackUpgradeResult(): void {
  fs.rmSync(resolveUpgradeResultPath(), { force: true });
}

/** Holds the data backup from the last pin move (stackDataBackup.ts). */
function resolveUpgradeBackupsRoot(): string {
  return path.join(resolveAssistantStackHome(), 'backups');
}

function resolvePreviousProjectRoot(): string {
  return path.join(resolveAssistantStackHome(), 'project.previous');
}

/**
 * Download and extract the pinned sovereign-agent-stack archive into userData/project.
 * Skips download when project already has compose + matching provision marker ref.
 *
 * Moving to a new ref keeps the user's data and generated secrets (see
 * PRESERVED_PROJECT_PATHS): `beforeReplace` stops the running stack, the data a release may
 * migrate is backed up (stackDataBackup.ts), the new tree is swapped in, and setup.sh
 * re-runs to fill in anything the new stack needs.
 */
export async function ensureSovereignProjectProvisioned(
  options: {
    ref?: string;
    /** Called before an existing tree is replaced, e.g. to stop the stack running from it. */
    beforeReplace?: () => Promise<void>;
    onProgress?: ProvisionProgressCallback;
    fetchImpl?: typeof fetch;
    /**
     * Expected SHA-256 of the archive. Defaults to the pinned hash for the pinned ref;
     * null skips the check (another ref, set only by tests).
     */
    archiveSha256?: string | null;
  } = {}
): Promise<string> {
  requireStackCapability('provision');
  const ref = options.ref ?? SOVEREIGN_AGENT_STACK_REF;
  const archiveSha256 =
    options.archiveSha256 !== undefined
      ? options.archiveSha256
      : ref === SOVEREIGN_AGENT_STACK_REF
        ? SOVEREIGN_AGENT_STACK_ARCHIVE_SHA256
        : null;
  const onProgress = options.onProgress;
  const projectRoot = resolveAssistantProjectRoot();
  const journalPath = resolveUpgradeJournalPath();

  if (await recoverInterruptedProjectSwap(journalPath)) {
    onProgress?.('Finished an interrupted agent stack upgrade.');
    await removeLeftoverStagingDirs();
  }
  const marker = readProvisionMarker();

  if (
    looksLikeProjectRoot(projectRoot) &&
    marker?.projectRef === ref &&
    fs.existsSync(path.join(projectRoot, 'scripts', 'setup.sh'))
  ) {
    return projectRoot;
  }

  onProgress?.(
    `Downloading ${SOVEREIGN_AGENT_STACK_GITHUB_URL} @ ${ref.slice(0, 12)}…`
  );

  const home = resolveAssistantStackHome();
  await fs.promises.mkdir(home, { recursive: true });

  // Stage beside the project so the swap is a rename on one volume, not a copy of data/.
  const tmpDir = await fs.promises.mkdtemp(path.join(home, '.staging-'));
  const zipPath = path.join(tmpDir, 'stack.zip');
  const extractDir = path.join(tmpDir, 'extract');

  try {
    await downloadArchive(
      sovereignAgentStackArchiveUrl(ref),
      zipPath,
      options.fetchImpl,
      onProgress
    );
    if (archiveSha256) {
      await verifyArchiveSha256(zipPath, archiveSha256, sovereignAgentStackArchiveUrl(ref));
    }
    await fs.promises.mkdir(extractDir, { recursive: true });
    onProgress?.('Extracting agent stack archive…');
    const extract = zipExtractCommand(zipPath, extractDir);
    await execFileAsync(extract.file, extract.args);

    const entries = await fs.promises.readdir(extractDir, { withFileTypes: true });
    const top = entries.find((e) => e.isDirectory());
    if (!top) {
      throw new Error('Agent stack archive did not contain a top-level directory.');
    }
    const extractedRoot = path.join(extractDir, top.name);
    if (!looksLikeProjectRoot(extractedRoot)) {
      throw new Error(
        `Extracted archive is missing ${BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE}.`
      );
    }

    const replacedTree = fs.existsSync(projectRoot);
    if (replacedTree) {
      onProgress?.('Stopping the agent stack to upgrade it…');
      try {
        await options.beforeReplace?.();
      } catch (error) {
        // Don't move data out from under running containers. A tree compose can't
        // read has nothing running from it, so carry on in that case.
        if (looksLikeProjectRoot(projectRoot)) {
          const message = errorText(error);
          throw new Error(`Couldn’t stop the agent stack before upgrading it: ${message}`, {
            cause: error,
          });
        }
      }
      // A new release can migrate data in place with no way back (n8n's database, Hermes
      // state), so keep a copy from before the move.
      onProgress?.('Backing up agent data before the upgrade…');
      const backup = await backupStackDataBeforeUpgrade({
        dataRoot: path.join(projectRoot, 'data'),
        backupsRoot: resolveUpgradeBackupsRoot(),
        name: `data-at-${(marker?.projectRef ?? 'unknown').slice(0, 12)}`,
      });
      if (backup) onProgress?.(`Backed up agent data to ${backup}.`);
      onProgress?.('Upgrading the agent stack and keeping your data…');
      await swapProjectTreePreservingData({
        projectRoot,
        nextRoot: extractedRoot,
        previousRoot: resolvePreviousProjectRoot(),
        journalPath,
      });
    } else {
      await fs.promises.mkdir(path.dirname(projectRoot), { recursive: true });
      await fs.promises.rename(extractedRoot, projectRoot);
    }

    await writeProvisionMarker({
      projectRef: ref,
      // A new tree needs setup.sh again; it keeps existing secrets and adds new ones.
      hostSetupComplete: false,
      provisionedAt: new Date().toISOString(),
      hostSetupAt: undefined,
      projectVersion: stackVersionForRef(ref) ?? undefined,
      // The stack's upgrade hooks run after setup.sh (stackUpgradeHooks.ts). A move whose hooks
      // haven't run yet keeps its starting point, so each hook between the two runs once.
      upgradeFrom: upgradeFromFor(marker, replacedTree),
    });

    onProgress?.('Agent stack project ready.');
    return projectRoot;
  } finally {
    // While the upgrade journal exists, the new tree in tmpDir may hold the user's data:
    // the swap couldn't be undone, and the next launch finishes it from there.
    if (!fs.existsSync(journalPath)) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch((): undefined => undefined);
    }
  }
}

/** Where a pin move started from, for the upgrade hooks; undefined for a fresh install. */
function upgradeFromFor(
  marker: AssistantStackProvisionMarker | null,
  replacedTree: boolean
): AssistantStackProvisionMarker['upgradeFrom'] {
  if (!replacedTree || !marker) return undefined;
  if (marker.upgradeFrom) return marker.upgradeFrom;
  return {
    ref: marker.projectRef,
    version: marker.projectVersion ?? stackVersionForRef(marker.projectRef),
  };
}

/** Remove staging dirs kept for an unfinished upgrade, once recovery has finished it. */
async function removeLeftoverStagingDirs(): Promise<void> {
  const home = resolveAssistantStackHome();
  const names = await fs.promises.readdir(home).catch((): string[] => []);
  for (const name of names) {
    if (name.startsWith('.staging-')) {
      await fs.promises.rm(path.join(home, name), { recursive: true, force: true });
    }
  }
}

async function verifyArchiveSha256(
  filePath: string,
  expected: string,
  url: string
): Promise<void> {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  const actual = hash.digest('hex');
  if (actual !== expected.toLowerCase()) {
    persistDebugLog('assistant-stack', 'agent stack archive checksum mismatch', {
      url,
      expected,
      actual,
    });
    throw new Error(
      `The agent stack download didn’t match its pinned checksum (expected ${expected}, got ${actual}): ${url}`
    );
  }
}

async function downloadArchive(
  url: string,
  destPath: string,
  fetchImpl: typeof fetch = fetch,
  onProgress?: ProvisionProgressCallback
): Promise<void> {
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'Boundary-Desktop' },
    redirect: 'follow',
  });
  if (!response.ok || !response.body) {
    throw new Error(
      `Failed to download agent stack archive (${response.status} ${response.statusText}): ${url}`
    );
  }

  const contentLengthHeader = response.headers.get('content-length');
  const contentLength = contentLengthHeader ? Number(contentLengthHeader) : 0;
  const hasLength = Number.isFinite(contentLength) && contentLength > 0;

  let received = 0;
  let lastEmit = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      received += chunk.length;
      const now = Date.now();
      if (onProgress && hasLength && now - lastEmit >= 250) {
        lastEmit = now;
        const pct = Math.min(99, Math.round((received / contentLength) * 100));
        onProgress(`Downloading archive ${pct}%`);
      } else if (onProgress && !hasLength && now - lastEmit >= 2_000) {
        lastEmit = now;
        const mb = (received / (1024 * 1024)).toFixed(1);
        onProgress(`Downloading archive… ${mb} MB`);
      }
      cb(null, chunk);
    },
  });
  // fetch returns a web ReadableStream; convert it so the counter sees each chunk.
  const body = Readable.fromWeb(response.body as unknown as NodeWebReadableStream<Uint8Array>);
  await pipeline(body, counter, createWriteStream(destPath));
  if (onProgress && hasLength) {
    onProgress('Downloading archive 100%');
  }
}

/** Exported for tests */
export const __test = {
  looksLikeProjectRoot,
  downloadArchive,
};
