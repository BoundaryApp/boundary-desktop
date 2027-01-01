import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { errorName } from '../../../../shared/utils/errorText';
import { isRecord } from '../../../../shared/utils/isRecord';
import { writeFileAtomic } from '../../../fsAtomic';
import { persistDebugLog } from '../../../persistDebugLog';
import { getContainerRuntime, runCli } from '../../containerRuntime';
import { hasStackCapability } from '../../stackHost/capabilities';
import { ensureOpenCodeConfigFile, resolveAssistantDataRoot } from '../assistantPaths';
import { isLocalAssistantStackMode } from '../localStackMode';
import { tryResolveAssistantRoot } from '../resolveAssistantRoot';
import { runBoundaryCompose } from '../stackCompose';
import { activeSessionIds } from './codingAgentBusy';
import { codingRootsFromPaths, envShadowTargets, folderFacts } from './codingGrantRules';
import { codingGrantPaths, currentStackDataMasks, ensureCodingShadowSource, ensureStackDataMaskSource } from './codingMounts';
import {
  createFolderContainers,
  type FolderContainer,
  type FolderContainerDeps,
  type FolderContainers,
  type FolderGrant,
  type FolderLease,
} from './folderContainerManager';
import type { FailReason } from './folderContainerRules';
import {
  codingInstallId,
  ensureFolderContainerDirs,
  FOLDER_LABEL,
  folderContainerId,
  folderContainerPaths,
  folderServiceRevision,
  folderSessionsRoot,
  folderUpArgs,
  INSTALL_LABEL,
  isFolderContainerId,
  OPENCODE_CONTAINER_PORT,
  REVISION_LABEL,
  writeFolderServers,
  writeFolderService,
  type FolderContainerPaths,
  type FolderServiceSpec,
} from './folderContainers';
import { openCodeClient } from './openCodeClient';
import { runningCommands, sessionDirectories } from './openCodeSessions';

/**
 * Folder containers on the real engine (ADR 0028 §14). Nothing here runs until `opencode-mcp`'s
 * `/health` reports `folder_servers`, which no stack does yet.
 */

const CLI_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 90_000;
/** Lets OpenCode close its database. */
const STOP_SECONDS = '5';

type Run = (args: string[], options: { timeout: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal }) => Promise<{ stdout: string }>;

export interface FolderEngine {
  /** The engine's own command line. */
  cli: Run;
  /** Compose with the stack's files. */
  compose: Run;
}

const liveEngine: FolderEngine = {
  cli: async (args, options) => runCli(await getContainerRuntime(), args, options),
  compose: (args, options) => runBoundaryCompose(args, options),
};

const FAILURE_TEXT: Record<FailReason, string> = {
  'folder-missing': 'This folder no longer exists on the user’s computer.',
  exited: 'The coding agent for this folder stopped. Start the task again.',
  'not-answering': `The coding agent for this folder stopped answering, so ${APP_NAME} removed it. Start the task again.`,
  start: `${APP_NAME} couldn’t start the coding agent for this folder.`,
};

// --- What the engine says -----------------------------------------------------

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** One entry of `inspect`, or null for a container without this install's label and a folder's id. */
function containerOf(entry: unknown, installId: string): FolderContainer | null {
  const { Id: containerId, Config, State, NetworkSettings } = record(entry);
  const { Labels, Env, WorkingDir } = record(Config);
  const labels = record(Labels);
  const id = labels[FOLDER_LABEL];
  if (typeof containerId !== 'string' || typeof id !== 'string') return null;
  if (labels[INSTALL_LABEL] !== installId || !isFolderContainerId(id)) return null;
  const published = record(record(NetworkSettings).Ports)[`${OPENCODE_CONTAINER_PORT}/tcp`];
  const port = Number(record(Array.isArray(published) ? published[0] : null).HostPort);
  const password = (Array.isArray(Env) ? Env : []).find(
    (item): item is string => typeof item === 'string' && item.startsWith('OPENCODE_SERVER_PASSWORD=')
  );
  const revision = labels[REVISION_LABEL];
  return {
    containerId,
    id,
    directory: typeof WorkingDir === 'string' ? WorkingDir : '',
    revision: typeof revision === 'string' ? revision : '',
    exited: !['running', 'restarting', 'paused'].includes(String(record(State).Status)),
    port: Number.isInteger(port) && port > 0 ? port : null,
    password: password?.slice('OPENCODE_SERVER_PASSWORD='.length) ?? '',
  };
}

async function listContainers(engine: FolderEngine, installId: string): Promise<FolderContainer[]> {
  const timeout = CLI_TIMEOUT_MS;
  const { stdout } = await engine.cli(['ps', '-aq', '--no-trunc', '--filter', `label=${INSTALL_LABEL}=${installId}`], { timeout });
  const ids = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (ids.length === 0) return [];
  const entries: unknown = JSON.parse((await engine.cli(['inspect', '--type', 'container', ...ids], { timeout })).stdout);
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => containerOf(entry, installId))
    .filter((container) => container !== null);
}

/** What runs in a container. A command list it doesn't give counts as a command. */
export async function probeFolderContainer(
  container: Pick<FolderContainer, 'port' | 'password' | 'directory'>,
  connect = openCodeClient
): Promise<{ active: boolean; commands: boolean } | null> {
  if (container.port === null) return null;
  const client = await connect({ port: container.port, password: container.password });
  const active = activeSessionIds(await client.getJson('/api/session/active'));
  if (!active) return null;
  try {
    // OpenCode lists commands by exact folder, and a task can work in one below the granted folder.
    const directories = new Set([container.directory, ...(await sessionDirectories(client))]);
    const lists = await Promise.all([...directories].map((directory) => runningCommands(client, directory)));
    return { active: active.length > 0, commands: lists.some((list) => list === null || list.length > 0) };
  } catch {
    return { active: active.length > 0, commands: true };
  }
}

// --- Files --------------------------------------------------------------------

const LEASE_MAX_BYTES = 128;

async function readNoFollow(file: string): Promise<string> {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(LEASE_MAX_BYTES), 0, LEASE_MAX_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readLeaseFiles(dir: string): Promise<FolderLease[]> {
  const names = await fs.promises.readdir(dir).catch((): string[] => []);
  const found = await Promise.all(
    names.filter(isFolderContainerId).map(async (id): Promise<FolderLease | null> => {
      // A coding container can't write here, but `opencode-mcp` can, so a link isn't followed.
      const file = path.join(dir, id);
      const stat = await fs.promises.lstat(file).catch((): null => null);
      if (!stat?.isFile() || stat.size > LEASE_MAX_BYTES) return null;
      const value = (await readNoFollow(file).catch((): string => '')).trim();
      // Empty while it is being written: the next look, a second later, has it.
      return /^[\w-]+$/.test(value) ? { id, file: value, mtimeMs: stat.mtimeMs } : null;
    })
  );
  return found.filter((lease) => lease !== null);
}

async function readRemovedFile(file: string): Promise<Record<string, number>> {
  try {
    const parsed: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return Object.fromEntries(
      Object.entries(record(parsed)).filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    );
  } catch {
    // Missing or damaged: the 30 days start again.
    return {};
  }
}

function currentGrants(installId: string): FolderGrant[] {
  const all = [...new Set(codingGrantPaths().map((item) => path.resolve(item)))];
  const roots = new Set(codingRootsFromPaths(all));
  return all.map((root) => ({
    id: folderContainerId(root, installId),
    root,
    missing: !folderFacts(root).isDirectory,
    covered: !roots.has(root),
  }));
}

export interface FolderRuntimeOptions {
  engine?: FolderEngine;
  paths?: FolderContainerPaths;
  installId?: string;
  /** The stack's own folder. */
  stackRoot: string;
  grants?: () => FolderGrant[];
}

export function folderContainerDeps(options: FolderRuntimeOptions): FolderContainerDeps {
  const { engine = liveEngine, paths = folderContainerPaths(), installId = codingInstallId(), stackRoot } = options;
  const dataRoot = resolveAssistantDataRoot(stackRoot);
  const sessionsRoot = folderSessionsRoot(dataRoot);

  async function serviceOf({ id, root }: FolderGrant): Promise<{ spec: FolderServiceSpec; revision: string }> {
    const masks = currentStackDataMasks([root]);
    const openCodeConfigFile = await ensureOpenCodeConfigFile(stackRoot, dataRoot);
    const spec: FolderServiceSpec = {
      id,
      installId,
      root,
      shadows: envShadowTargets(root),
      shadowSource: ensureCodingShadowSource(),
      maskedDataDirs: masks.dataDirs,
      maskSource: ensureStackDataMaskSource(masks.source),
      openCodeConfigFile,
      sessionsDir: path.join(sessionsRoot, id),
    };
    return { spec, revision: folderServiceRevision(spec, await fs.promises.readFile(openCodeConfigFile, 'utf8')) };
  }

  return {
    grants: options.grants ?? (() => currentGrants(installId)),
    revision: async (grant) => (await serviceOf(grant)).revision,
    leases: () => readLeaseFiles(paths.leasesDir),
    list: () => listContainers(engine, installId),
    probe: (container) => probeFolderContainer(container),
    async start(grant, signal) {
      const { spec, revision } = await serviceOf(grant);
      await fs.promises.mkdir(spec.sessionsDir, { recursive: true });
      const file = await writeFolderService(spec, revision, paths);
      await engine.compose(folderUpArgs(file, grant.id), {
        timeout: START_TIMEOUT_MS,
        env: { BOUNDARY_FOLDER_PASSWORD: randomBytes(24).toString('hex') },
        signal,
      });
    },
    async remove({ containerId }) {
      const timeout = CLI_TIMEOUT_MS;
      // Not running, or gone: `rm` settles which.
      await engine.cli(['stop', '-t', STOP_SECONDS, containerId], { timeout }).catch((): null => null);
      try {
        await engine.cli(['rm', '-f', '-v', containerId], { timeout });
      } catch (error) {
        if ((await listContainers(engine, installId)).some((item) => item.containerId === containerId)) throw error;
      }
    },
    publish: (servers) => writeFolderServers(servers, paths),
    async sessionFolders() {
      const names = await fs.promises.readdir(sessionsRoot).catch((): string[] => []);
      return names.filter(isFolderContainerId);
    },
    async forgetSessions(id) {
      if (!isFolderContainerId(id)) throw new Error('Not a folder container id');
      await fs.promises.rm(path.join(sessionsRoot, id), { recursive: true, force: true });
    },
    readRemoved: () => readRemovedFile(paths.removedFile),
    writeRemoved: (removed) => writeFileAtomic(paths.removedFile, `${JSON.stringify(removed)}\n`, { mode: 0o600 }),
    failureText: (reason) => FAILURE_TEXT[reason],
    log: (message, details) => persistDebugLog('coding', message, details),
  };
}

// --- With the stack -----------------------------------------------------------

const SUPPORT_TRIES = 6;
const SUPPORT_WAIT_MS = 10_000;

/** Whether `opencode-mcp` looks servers up per folder (change request 0071 R4), or null when it doesn't answer. */
export async function folderServersSupported(engine: FolderEngine = liveEngine): Promise<boolean | null> {
  try {
    const { stdout } = await engine.compose(
      ['exec', '-T', 'opencode-mcp', 'curl', '-sf', 'http://127.0.0.1:8000/health'],
      { timeout: CLI_TIMEOUT_MS }
    );
    return record(JSON.parse(stdout)).folder_servers === 1;
  } catch {
    return null;
  }
}

export interface FolderLifecycleDeps {
  /** This computer's managed stack, or null for any other, whose containers aren't Boundary's. */
  stackRoot(): string | null;
  supported(): Promise<boolean | null>;
  /** Whether this install ever ran folder containers, so some may be left. */
  used(): boolean;
  prepare(): Promise<void>;
  create(stackRoot: string): FolderContainers;
  log(message: string, details: Record<string, unknown>): void;
}

const liveLifecycle: FolderLifecycleDeps = {
  stackRoot: () =>
    isLocalAssistantStackMode() || !hasStackCapability('hostFolders') ? null : tryResolveAssistantRoot().root,
  supported: () => folderServersSupported(),
  used: () => fs.existsSync(folderContainerPaths().servicesDir),
  prepare: () => ensureFolderContainerDirs(),
  create: (stackRoot) => createFolderContainers(folderContainerDeps({ stackRoot })),
  log: (message, details) => persistDebugLog('coding', message, details),
};

export function createFolderContainersLifecycle(deps: FolderLifecycleDeps = liveLifecycle) {
  let running: FolderContainers | null = null;
  /** Moves on with each start and stop, so a start that waits for an answer notices. */
  let turn = 0;

  async function removeLeftOvers(): Promise<void> {
    const root = deps.used() ? deps.stackRoot() : null;
    if (root) await deps.create(root).stop();
  }

  return {
    /** Once the stack is ready. Does nothing on a stack without support. */
    async start(): Promise<void> {
      const mine = ++turn;
      const root = deps.stackRoot();
      if (!root) return;
      if (running) return running.start();
      let supported = await deps.supported();
      // No answer: it may still be starting, or the coding agent is off.
      for (let tries = 1; supported === null && tries < SUPPORT_TRIES && mine === turn; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, SUPPORT_WAIT_MS));
        if (mine === turn) supported = await deps.supported();
      }
      if (mine !== turn) return;
      if (!supported) return removeLeftOvers();
      await deps.prepare();
      if (mine !== turn) return;
      running = deps.create(root);
      await running.start();
    },
    /** Before the stack's own stop. Never rejects. */
    async stop(): Promise<void> {
      turn += 1;
      const current = running;
      running = null;
      try {
        await (current ? current.stop() : removeLeftOvers());
      } catch (error) {
        deps.log('folder containers not removed', { error: errorName(error) });
      }
    },
    changed(): void {
      running?.changed();
    },
  };
}

const lifecycle = createFolderContainersLifecycle();

export function startFolderContainersInBackground(): void {
  void lifecycle.start().catch((error: unknown) =>
    persistDebugLog('coding', 'folder containers not started', { error: errorName(error) })
  );
}

export function stopFolderContainers(): Promise<void> {
  return lifecycle.stop();
}

/** The OpenCode config or the grants changed. */
export function folderContainersChanged(): void {
  lifecycle.changed();
}
