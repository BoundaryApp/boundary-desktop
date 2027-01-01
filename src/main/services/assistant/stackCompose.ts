/**
 * Compose plumbing for the managed stack: ports, the compose context and runs, the ps reconcile,
 * the health wait and the stack status.
 */
import { APP_NAME, IS_SEPARATE_INSTANCE } from '../../../shared/buildIdentity';
import fs from 'node:fs';
import path from 'node:path';
import { portInUse } from '../../portInUse';
import { pollUntil } from '../../pollUntil';
import {
  ASSISTANT_STACK_DOWN_TIMEOUT_MS,
  ASSISTANT_STACK_HEALTH_INTERVAL_MS,
  ASSISTANT_STACK_HEALTH_TIMEOUT_MS,
  BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE,
  HERMES_SETUP_COMPOSE_PROFILE,
  BOUNDARY_ASSISTANT_CONTAINER_PREFIX,
  BOUNDARY_ASSISTANT_IMAGE_PREFIX,
  BOUNDARY_ASSISTANT_PROJECT_NAME,
  BOUNDARY_HERMES_TERMINAL_BACKEND,
  BOUNDARY_WEB_SEARCH_URL,
  DEFAULT_ASSISTANT_STACK_PORTS,
} from '../../../shared/assistantStackConstants';
import { WEB_SEARCH_MODE_ENV } from './webSearchModeOverrides';
import {
  addonComposeProfiles,
  boundaryComposeProfileArgs,
  boundaryComposeProfileList,
} from '../addons/addonComposeState';
import { buildAssistantUiServiceCards } from '../../../shared/assistantUiServices';
import { mergeServiceProgress, PROGRESS } from '../../../shared/assistantStackLifecycle';
import {
  applyLocalImageListing,
  parseComposeProgressLine,
  resolveContainerFromProgressId,
  startElapsedHeartbeat,
} from './composeEvents';
import type {
  AssistantStackPortKey,
  AssistantStackPorts,
  AssistantStackServicePhase,
  AssistantStackServiceProgress,
  AssistantStackStatus,
} from '../../../shared/types/assistantStack';
import {
  getContainerRuntime,
  runCli,
  runCompose,
  runComposeStreaming,
} from '../containerRuntime';
import { type ProjectEnv } from './projectEnv';
import { readStackEnv, writeStackEnvValues } from './stackEnv';
import { staleTimeoutOverride } from './hermesStreamTimeout';
import {
  ensureOpenCodeConfigFile,
  hermesConfigExists,
  removeIncompleteHermesProfiles,
  resolveAssistantDataRoot,
  resolveAssistantWorkspaceRoot,
  resolveAssistantStackHome,
  resolveBoundaryOverlayPath,
} from './assistantPaths';
import {
  getLastAppliedLlm,
  getStoredAssistantPorts,
  getStoredIsolationMode,
  getStoredPortOffset,
  isAssistantStackSetupComplete,
  getWebSearchMode,
} from './AssistantStackStore';
import { isLocalAssistantStackMode } from './localStackMode';
import { LIVE_STACK_PS_ARGS, liveForeignProjectsAt } from './liveLocalStack';
import { tryResolveAssistantRoot } from './resolveAssistantRoot';
import { getStackEndpoints, stackFilesAt } from '../stackHost/activeStack';
import type { StackFiles } from '../stackHost/types';
import {
  chooseAssistantPorts,
  keepOrReplaceStoredPorts,
  portSetCandidates,
  type AssistantPortSet,
} from './assistantPortChoice';
import { persistDebugLog } from '../../persistDebugLog';
import { ComposeTimeline, composeServiceFor, composeTimeoutMessage } from './composeTimeline';
import type { StartKind } from '../../../shared/startupTiming';
import { activeAssistantStackIdentity } from './assistantStackIdentity';
import { folderStackEnv } from './coding/codingMounts';
import { hermesProjectsOverlayExists, resolveHermesProjectsOverlayPath } from './hermes/hermesProjectsOverlay';
import { buildEngineOverlayYaml, composeIncludePaths, ENGINE_OVERLAY_FILENAME } from './engineOverlay';
import { type RuntimeKind } from '../containerRuntime/types';
import { errorText } from '../../../shared/utils/errorText';
import {
  currentStartTimer,
  emitProgress,
  emitStage,
  getAssistantStackLifecycle,
  handleProgressLine,
  isFirstRunStart,
  noteReadiness,
  setLifecycle,
} from './stackLifecycle';

/** Free on both 127.0.0.1 and 0.0.0.0, so a wildcard listener on macOS counts as taken. */
async function isPortFree(port: number): Promise<boolean> {
  return !(await portInUse(port));
}

export async function arePortsAvailable(ports: AssistantStackPorts): Promise<boolean> {
  const values = Object.values(ports);
  const checks = await Promise.all(values.map((port) => isPortFree(port)));
  return checks.every(Boolean);
}

/** Whether any container of Boundary's Compose project is running (and so holds its ports). */
async function boundaryStackRunning(): Promise<boolean> {
  const runtime = await getContainerRuntime();
  const { stdout } = await runCli(
    runtime,
    ['ps', '-q', '--filter', `label=com.docker.compose.project=${BOUNDARY_ASSISTANT_PROJECT_NAME}`],
    { timeout: 30_000 }
  );
  return stdout.trim().length > 0;
}

/**
 * The stored ports once setup is complete (when asked to prefer them), unless another
 * program now holds one of them while Boundary's own stack is stopped. Otherwise the first
 * fully free set: the defaults, then each offset in BOUNDARY_ASSISTANT_PORT_OFFSETS. Throws,
 * naming the busy ports, when no set is free.
 */
export async function resolveAssistantPorts(options?: {
  preferStored?: boolean;
}): Promise<AssistantPortSet> {
  // A separate instance stays off the defaults, which the default build may claim later.
  const candidates = portSetCandidates({ includeDefaults: !IS_SEPARATE_INSTANCE });
  let choice: AssistantPortSet | Awaited<ReturnType<typeof chooseAssistantPorts>>;
  if (options?.preferStored && isAssistantStackSetupComplete()) {
    const isolationMode = getStoredIsolationMode();
    const stored: AssistantPortSet = {
      ports: getStoredAssistantPorts(),
      isolationMode,
      portOffset: isolationMode === 'offset-ports' ? getStoredPortOffset() : 0,
    };
    // The developer stack's own ports are not Boundary's to move.
    if (isLocalAssistantStackMode()) return stored;
    const busy: number[] = [];
    choice = await keepOrReplaceStoredPorts(stored, {
      candidates,
      isPortFree: async (port) => {
        const free = await isPortFree(port);
        if (!free) busy.push(port);
        return free;
      },
      ownStackRunning: boundaryStackRunning,
    });
    if (choice === stored) return stored;
    if (!('busy' in choice)) {
      persistDebugLog('assistant-stack', 'stored ports busy, moving', {
        from: stored.portOffset,
        to: choice.portOffset,
        busy,
      });
    }
  } else {
    choice = await chooseAssistantPorts(candidates, (port) => isPortFree(port));
  }
  if ('busy' in choice) {
    persistDebugLog('assistant-stack', 'no free port set', { busy: choice.busy });
    throw new Error(choice.message);
  }
  return choice;
}

export function portsToComposeEnv(ports: AssistantStackPorts): NodeJS.ProcessEnv {
  // Host publish ports may be offset for dual-stack. Most of the stack's port variables are
  // host-only (v0.2.0+), so Boundary sets them directly. HERMES_*_PORT and LightRAG's PORT
  // are also read inside the container (bootstrap writes API_SERVER_PORT from
  // HERMES_API_SERVER_PORT), so they stay at the defaults and the overlay publishes
  // BOUNDARY_*_HOST_PORT instead.
  return {
    SEARXNG_PORT: String(ports.searxng),
    HERMES_WEBUI_PORT: String(ports.webui),
    NEO4J_HTTP_HOST_PORT: String(ports.neo4jHttp),
    NEO4J_BOLT_HOST_PORT: String(ports.neo4jBolt),
    OPENCODE_PORT: String(ports.opencode),
    GPTR_PORT: String(ports.gptResearcher),
    N8N_HOST_PORT: String(ports.n8n),
    LLM_PROXY_ADMIN_PORT: String(ports.llmProxyAdmin),
    DETECTOR_PORT: String(ports.detector),
    BOUNDARY_HERMES_GATEWAY_HOST_PORT: String(ports.gateway),
    BOUNDARY_HERMES_API_HOST_PORT: String(ports.apiServer),
    BOUNDARY_HERMES_DASHBOARD_HOST_PORT: String(ports.dashboard),
    BOUNDARY_LIGHTRAG_HOST_PORT: String(ports.lightrag),
    HERMES_GATEWAY_PORT: String(DEFAULT_ASSISTANT_STACK_PORTS.gateway),
    HERMES_API_SERVER_PORT: String(DEFAULT_ASSISTANT_STACK_PORTS.apiServer),
    HERMES_DASHBOARD_PORT: String(DEFAULT_ASSISTANT_STACK_PORTS.dashboard),
  };
}

function buildComposeFileArgs(overlayPath: string, engineOverlayPath: string | null): string[] {
  const args = ['-f', BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE, '-f', overlayPath];
  if (hermesProjectsOverlayExists()) {
    args.push('-f', resolveHermesProjectsOverlayPath());
  }
  if (engineOverlayPath) {
    args.push('-f', engineOverlayPath);
  }
  return args;
}

/**
 * Writes the engine overlay for `kind` and returns its path, or removes a stale one and returns
 * null when `kind` needs none (engineOverlay.ts, change request 0041). Reads the stack's
 * `docker-compose.yml` and every file its `include:` list names. Runs before every compose
 * call, so a switch between Docker and Podman, or a pinned stack that no longer needs it, takes
 * effect at the next call.
 */
export function syncEngineOverlay(
  kind: RuntimeKind,
  root: string,
  overlayPath = path.join(resolveAssistantStackHome(), ENGINE_OVERLAY_FILENAME)
): string | null {
  const read = (relPath: string): string | null => {
    try {
      return fs.readFileSync(path.join(root, relPath), 'utf8');
    } catch {
      // No compose file: compose itself reports that.
      return null;
    }
  };
  const base = read(BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE) ?? '';
  const included = composeIncludePaths(base).map(read);
  const yaml = buildEngineOverlayYaml(kind, [base, ...included.filter((text): text is string => text !== null)]);
  if (!yaml) {
    fs.rmSync(overlayPath, { force: true });
    return null;
  }
  let current: string | null = null;
  try {
    current = fs.readFileSync(overlayPath, 'utf8');
  } catch {
    // Not written yet.
  }
  if (current !== yaml) {
    fs.mkdirSync(path.dirname(overlayPath), { recursive: true });
    fs.writeFileSync(overlayPath, yaml, 'utf8');
  }
  return overlayPath;
}

export function buildProjectArgs(overlayPath: string, engineOverlayPath: string | null = null): string[] {
  return ['-p', BOUNDARY_ASSISTANT_PROJECT_NAME, ...buildComposeFileArgs(overlayPath, engineOverlayPath)];
}

/** Fetches `url` with a 5-second limit, or null when it doesn't answer. */
async function fetchWithin5s(url: string): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    return await fetch(url, { signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** True when `url` answers 2xx within 5 seconds. */
export async function httpGetOk(url: string): Promise<boolean> {
  return (await fetchWithin5s(url))?.ok ?? false;
}

/** True when `url` answers at all (any status) within 5 seconds. */
export async function httpAnswers(url: string): Promise<boolean> {
  return (await fetchWithin5s(url)) !== null;
}

export async function waitUntilAssistantHealthy(
  ports: AssistantStackPorts,
  timeoutMs = ASSISTANT_STACK_HEALTH_TIMEOUT_MS
): Promise<void> {
  const healthUrl = getStackEndpoints().portUrl(ports.apiServer, '/health');
  // Keep checklist honest when health runs after configureLlm (post-restart).
  if (getAssistantStackLifecycle().stage !== 'health' && getAssistantStackLifecycle().phase !== 'ready') {
    emitStage('health', 'Waiting for Hermes health check…');
  }
  const healthy = await pollUntil({
    check: () => httpGetOk(healthUrl),
    timeoutMs,
    intervalMs: ASSISTANT_STACK_HEALTH_INTERVAL_MS,
    onMiss: showHermesHealthWait,
  });
  if (!healthy) throw new Error(`Hermes API did not become healthy at ${healthUrl} within ${timeoutMs}ms`);
}

/** Progress text and the Hermes service row between health checks. */
function showHermesHealthWait(elapsedMs: number): void {
  const elapsedSec = Math.floor(elapsedMs / 1000);
  emitProgress(
    elapsedSec > 0
      ? `Waiting for Hermes API to become healthy… ${elapsedSec}s`
      : 'Waiting for Hermes API to become healthy…'
  );
  const hermes = getAssistantStackLifecycle().services.find((s) => s.containerName === 'boundary-hermes');
  if (!hermes || hermes.state === 'done') return;
  setLifecycle({
    ...getAssistantStackLifecycle(),
    services: getAssistantStackLifecycle().services.map((s) =>
      s.containerName === 'boundary-hermes'
        ? mergeServiceProgress(
            s,
            {
              state: 'working',
              phase: 'health',
              statusText: 'Waiting for health…',
              progress: Math.max(s.progress, PROGRESS.started),
            },
            'health:hermes'
          )
        : s
    ),
  });
}

export function buildAssistantStackStatus(partial?: {
  ready?: boolean;
  lastError?: string;
}): AssistantStackStatus {
  const { root, error } = tryResolveAssistantRoot();
  let overlayPath: string | null;
  try {
    overlayPath = resolveBoundaryOverlayPath();
  } catch {
    overlayPath = null;
  }

  const ports = getStoredAssistantPorts();
  const endpoints = getStackEndpoints();
  // An SSH host throws for a port it doesn't forward, and before it is connected.
  const urlOrNull = (key: AssistantStackPortKey, urlPath: string): string | null => {
    try {
      return endpoints.url(key, urlPath);
    } catch {
      return null;
    }
  };
  const isolationMode = getStoredIsolationMode();
  const serviceCards = buildAssistantUiServiceCards((key, urlPath) => urlOrNull(key, urlPath) ?? '').filter(
    (card) => card.url !== ''
  );

  return {
    projectName: BOUNDARY_ASSISTANT_PROJECT_NAME,
    assistantRoot: root,
    assistantRootError: error,
    stack: activeAssistantStackIdentity(),
    dataDir: (() => {
      try {
        return root ? resolveAssistantDataRoot(root) : resolveAssistantDataRoot();
      } catch {
        return null;
      }
    })(),
    overlayPath,
    ports,
    isolationMode,
    apiBaseUrl: urlOrNull('apiServer', '/v1') ?? '',
    healthUrl: urlOrNull('apiServer', '/health') ?? '',
    setupComplete: isAssistantStackSetupComplete(),
    ready: Boolean(partial?.ready),
    lastError: partial?.lastError,
    // n8n, LightRAG and Neo4j open from their add-on pages.
    uiServices: serviceCards.filter((service) => !OWN_CARD_SERVICE_IDS.has(service.id)),
    addonServices: serviceCards.filter((service) => OWN_CARD_SERVICE_IDS.has(service.id)),
  };
}

/** UI services that open from an add-on page instead of from `uiServices`. */
const OWN_CARD_SERVICE_IDS = new Set(['n8n', 'lightrag', 'neo4j']);

export async function isAssistantStackReady(): Promise<boolean> {
  let healthUrl: string | null;
  try {
    healthUrl = getStackEndpoints().url('apiServer', '/health');
  } catch {
    // An SSH host that isn't connected yet.
    healthUrl = null;
  }
  const ready = healthUrl !== null && (await httpGetOk(healthUrl));
  noteReadiness(ready);
  return ready;
}

export async function getAssistantStackStatus(): Promise<AssistantStackStatus> {
  const ready = await isAssistantStackReady();
  return buildAssistantStackStatus({ ready });
}

function hostUidGidEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (typeof process.getuid === 'function') {
    env.HERMES_UID = String(process.getuid());
  }
  if (typeof process.getgid === 'function') {
    env.HERMES_GID = String(process.getgid());
  }
  return env;
}

/**
 * The stale-stream timeout Boundary last wrote to Hermes, for the bootstraps to write too. They
 * would size it from LLM_BINDING_HOST, the chain's first entry, where Boundary sizes it for the
 * slowest; Boundary then wrote its own value and restarted Hermes on every start. Empty before
 * the first model is applied, and when the stack's `.env` sets the timeout.
 */
async function staleTimeoutEnv(root: string): Promise<NodeJS.ProcessEnv> {
  const seconds = getLastAppliedLlm()?.staleTimeoutS;
  if (seconds === undefined) return {};
  const env = await readStackEnv(stackFilesAt(root), 'stack', '.env');
  if (staleTimeoutOverride(env.HERMES_PROXY_STALE_TIMEOUT) !== null) return {};
  return { HERMES_PROXY_STALE_TIMEOUT: String(seconds) };
}

export async function buildBoundaryComposeContext(options: {
  openCodeConfigFile?: string;
  workspaceRoot?: string;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<{
  root: string;
  overlayPath: string;
  runtime: Awaited<ReturnType<typeof getContainerRuntime>>;
  env: NodeJS.ProcessEnv;
  projectArgs: string[];
}> {
  const { root, error } = tryResolveAssistantRoot();
  if (!root) {
    throw new Error(error ?? 'Assistant root not found');
  }
  const overlayPath = resolveBoundaryOverlayPath();
  const dataRoot = resolveAssistantDataRoot(root);
  const workspaceRoot = options.workspaceRoot ?? resolveAssistantWorkspaceRoot();
  const openCodeConfigFile =
    options.openCodeConfigFile ?? (await ensureOpenCodeConfigFile(root, dataRoot));
  const runtime = await getContainerRuntime();
  const ports = getStoredAssistantPorts();
  // Podman's tmpfs fallback (change request 0041); none on Docker.
  const engineOverlayPath = syncEngineOverlay(runtime.kind, root);
  return {
    root,
    overlayPath,
    runtime,
    projectArgs: buildProjectArgs(overlayPath, engineOverlayPath),
    env: {
      ...portsToComposeEnv(ports),
      ...hostUidGidEnv(),
      BOUNDARY_ASSISTANT_DATA: dataRoot,
      // Shell, file and execute_code tools run in hermes-worker over ssh, which holds no
      // secrets; upstream's terminal-ssh.yml puts the workspace mounts there.
      HERMES_TERMINAL_BACKEND: BOUNDARY_HERMES_TERMINAL_BACKEND,
      // From stack v0.3.16 the terminal backend mounts an empty folder over this path's data/,
      // so the agent's tools can't reach state.db, profile .env files or SOUL.md through a coding
      // root. The stack's scripts/up.sh writes it into .env; Boundary runs compose itself.
      ASSISTANT_STACK_DIR: root,
      // A second copy beside a developer stack (the stack's docs/extending.md).
      CONTAINER_PREFIX: BOUNDARY_ASSISTANT_CONTAINER_PREFIX,
      IMAGE_PREFIX: BOUNDARY_ASSISTANT_IMAGE_PREFIX,
      BOUNDARY_OPENCODE_WORKSPACE: workspaceRoot,
      BOUNDARY_OPENCODE_CONFIG_FILE: openCodeConfigFile,
      // Still set OPENCODE_WORKSPACE_HOST for any base-compose references.
      OPENCODE_WORKSPACE_HOST: workspaceRoot,
      // Coding folders (ADR 0028 §4, change request 0003): opencode-mcp's allowlist, Hermes's
      // write-safe root, "the app will ask" for coding and context roots, and project aliases.
      // Folder projects (ADR 0080): write-safe roots that aren't coding roots.
      ...(await folderStackEnv()),
      COMPOSE_PROFILES: await boundaryComposeProfilesCsv(),
      // The Hermes bootstraps register the shared database's SQL MCP. setup.sh --db writes
      // this into .env, but an install already on the pinned tag doesn't re-run setup.
      SQL_MCP_ENABLED: '1',
      // The bootstraps register gptr-mcp as GPT Researcher tools on the default and browser
      // profiles, never api-server. Set here rather than with setup.sh --research, which
      // stacks before the research profile refuse as an unknown option.
      GPTR_MCP_ENABLED: '1',
      // The bootstraps register OpenCode's coding_* tools on the default and browser profiles,
      // never api-server. setup.sh --coding writes this into .env, but compose falls back to 0
      // without it, and from stack 0.3.15 `addon.sh disable opencode` can set it to 0 while
      // `coding` still starts both containers.
      OPENCODE_MCP_ENABLED: '1',
      // Routes mcp-searxng and GPT Researcher through search-gate, which COMPOSE_PROFILES
      // starts. Overrides a WEB_SEARCH_URL in the stack's .env.
      WEB_SEARCH_URL: BOUNDARY_WEB_SEARCH_URL,
      // Who answers Hermes's web searches and page reads. Always passed, so a line in the stack's
      // .env doesn't decide.
      [WEB_SEARCH_MODE_ENV]: getWebSearchMode(),
      // The overlay gives this to caldav-mcp only (calendar spec, Phase 0 S7).
      BOUNDARY_CALDAV_TZ: hostTimeZone(),
      ...(await staleTimeoutEnv(root)),
      ...options.env,
    },
  };
}

export async function runBoundaryCompose(
  args: string[],
  options: {
    timeout?: number;
    env?: NodeJS.ProcessEnv;
    openCodeConfigFile?: string;
    workspaceRoot?: string;
    signal?: AbortSignal;
  } = {}
): Promise<{ stdout: string; stderr: string }> {
  const ctx = await buildBoundaryComposeContext(options);
  return runCompose(ctx.runtime, [...ctx.projectArgs, ...args], {
    cwd: ctx.root,
    timeout: options.timeout,
    env: ctx.env,
    signal: options.signal,
  });
}

/**
 * Stream Compose with `--progress=json`. Until the first JSON event moves a card, `ps` is
 * polled every 1.5 s so the cards still advance; the events take over from there. Boundary
 * requires a Compose that has `--progress json` (2.29.1, assistantStackRequirements.ts).
 */
export async function runBoundaryComposeWithProgress(
  args: string[],
  options: {
    timeout?: number;
    env?: NodeJS.ProcessEnv;
    openCodeConfigFile?: string;
    workspaceRoot?: string;
    pollPs?: boolean;
  } = {}
): Promise<{ stdout: string; stderr: string }> {
  const ctx = await buildBoundaryComposeContext(options);
  const composeArgs = ['--progress', 'json', ...ctx.projectArgs, ...args];
  const isUp = args.includes('up');

  if (isUp) {
    await primeLocalImageProgress(ctx.runtime);
  }

  let sawJsonProgress = false;
  const startedAt = Date.now();
  const timeline = new ComposeTimeline(startedAt);
  // Filled in as the run ends; logged once in `finally`.
  const outcome: { code?: number | null; timedOut?: boolean; error?: string } = {};
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const onLine = (line: string) => {
    const event = parseComposeProgressLine(line);
    if (event) timeline.record(event);
    const before = getAssistantStackLifecycle().services;
    const passedMilestone = Boolean(event && isUp && currentStartTimer()?.noteComposeEvent(event));
    handleProgressLine(line);
    if (passedMilestone) setLifecycle({ ...getAssistantStackLifecycle() });
    if (getAssistantStackLifecycle().services !== before) {
      sawJsonProgress = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
    }
  };

  if (options.pollPs !== false) {
    pollTimer = setInterval(() => {
      void reconcileFromComposePs(ctx).catch(() => {
        /* best-effort */
      });
    }, 1_500);
  }

  try {
    const result = await runComposeStreaming(ctx.runtime, composeArgs, {
      cwd: ctx.root,
      timeout: options.timeout,
      env: ctx.env,
      onStdoutLine: onLine,
      onStderrLine: onLine,
    });
    outcome.code = result.code;
    outcome.timedOut = result.timedOut;

    if (result.timedOut) {
      // The two containers stuck longest; later ones are usually waiting on them.
      const unfinished = timeline.unfinished().slice(0, 2);
      const logs: Record<string, string> = {};
      for (const { container } of unfinished) {
        const tail = await collectServiceLogTail(ctx, composeServiceFor(container), 40).catch(() => '');
        if (tail) logs[container] = tail;
      }
      throw new Error(
        composeTimeoutMessage({
          minutes: Math.round((options.timeout ?? 0) / 60_000),
          unfinished,
          logs,
          composeOutput: result.stderr || result.stdout || '',
        })
      );
    }

    if (result.code !== 0 && result.code != null) {
      const detail = (result.stderr || result.stdout || '').trim().slice(-2_000);
      let bootstrapLogs = '';
      if (/hermes-api-bootstrap/i.test(detail)) {
        bootstrapLogs = await collectHermesBootstrapLogs(ctx).catch(() => '');
      }
      throw new Error(
        `Compose exited with code ${result.code}${detail ? `: ${detail}` : ''}${
          bootstrapLogs ? `\n\n--- hermes-api-bootstrap logs ---\n${bootstrapLogs}` : ''
        }`
      );
    }

    if (!sawJsonProgress) {
      await reconcileFromComposePs(ctx);
    }

    return { stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    outcome.error = errorText(error).slice(0, 300);
    throw error;
  } finally {
    if (pollTimer) clearInterval(pollTimer);
    persistDebugLog('assistant-stack', 'compose finished', {
      args,
      timeoutMs: options.timeout,
      ms: Date.now() - startedAt,
      firstRun: isFirstRunStart(),
      ...outcome,
      services: timeline.summary(),
    });
  }
}

type ComposeLogContext = {
  root: string;
  runtime: Awaited<ReturnType<typeof getContainerRuntime>>;
  env: NodeJS.ProcessEnv;
  projectArgs: string[];
};

async function collectHermesBootstrapLogs(ctx: ComposeLogContext): Promise<string> {
  return collectServiceLogTail(ctx, 'hermes-api-bootstrap', 120);
}

/** The last `lines` log lines of one Compose service, at most 2,000 characters. */
async function collectServiceLogTail(ctx: ComposeLogContext, service: string, lines: number): Promise<string> {
  const { stdout, stderr } = await runCompose(
    ctx.runtime,
    [
      ...ctx.projectArgs,
      ...(await boundaryComposeProfileArgs()),
      'logs',
      '--no-color',
      '--no-log-prefix',
      '--tail',
      String(lines),
      service,
    ],
    { cwd: ctx.root, timeout: 30_000, env: ctx.env }
  );
  return (stdout || stderr || '').trim().slice(-2_000);
}

/** Best-effort: mark cards Image ready when the image is already on the host. */
async function primeLocalImageProgress(
  runtime: Awaited<ReturnType<typeof getContainerRuntime>>
): Promise<void> {
  try {
    const { stdout } = await runCli(
      runtime,
      ['images', '--format', '{{.Repository}}:{{.Tag}}'],
      { timeout: 20_000 }
    );
    const lines = stdout.split('\n');
    const next = applyLocalImageListing(getAssistantStackLifecycle().services, lines);
    setLifecycle({
      ...getAssistantStackLifecycle(),
      services: next,
      message: getAssistantStackLifecycle().message ?? 'Starting assistant services…',
    });
  } catch {
    // Best effort: without the listing, cards fill from pull progress instead.
  }
}

async function reconcileFromComposePs(ctx: {
  root: string;
  runtime: Awaited<ReturnType<typeof getContainerRuntime>>;
  env: NodeJS.ProcessEnv;
  projectArgs: string[];
}): Promise<void> {
  try {
    const { stdout } = await runCompose(
      ctx.runtime,
      [...ctx.projectArgs, ...(await boundaryComposeProfileArgs()), 'ps', '-a', '--format', 'json'],
      { cwd: ctx.root, timeout: 30_000, env: ctx.env }
    );
    const lines = stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    let services = getAssistantStackLifecycle().services;
    for (const line of lines) {
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Some compose versions emit a single JSON array.
        try {
          const arr = JSON.parse(stdout) as Array<Record<string, unknown>>;
          for (const item of arr) {
            services = applyPsRow(services, item);
          }
          setLifecycle({ ...getAssistantStackLifecycle(), services });
          return;
        } catch {
          continue;
        }
      }
      services = applyPsRow(services, row);
    }
    setLifecycle({ ...getAssistantStackLifecycle(), services });
  } catch {
    /* ignore poll failures */
  }
}

export function applyPsRow(
  services: AssistantStackServiceProgress[],
  row: Record<string, unknown>
): AssistantStackServiceProgress[] {
  const name =
    (typeof row.Name === 'string' && row.Name) ||
    (typeof row.name === 'string' && row.name) ||
    (typeof row.Service === 'string' && row.Service) ||
    (typeof row.service === 'string' && row.service) ||
    '';
  const container = resolveContainerFromProgressId(name);
  if (!container) return services;

  // `State` is the bare state ("running"); the health check's result is in `Health`, and in
  // `Status` ("Up 2 minutes (healthy)"). `Health` is empty for a service without a check.
  const stateRaw = String(
    row.Health || row.health || row.Status || row.status || row.State || row.state || ''
  ).toLowerCase();
  let text = 'Updating…';
  let phase: AssistantStackServicePhase = 'working';
  let progress = 0.55;
  let state: AssistantStackServiceProgress['state'] = 'working';

  if (/\bhealthy\b/.test(stateRaw)) {
    text = 'Healthy';
    phase = 'healthy';
    progress = PROGRESS.healthy;
    state = 'done';
  } else if (stateRaw.includes('running') || stateRaw.includes('up')) {
    text = 'Started';
    phase = 'started';
    progress = PROGRESS.started;
    state = 'working';
  } else if (stateRaw.includes('exited') || stateRaw.includes('stopped')) {
    text = getAssistantStackLifecycle().phase === 'stopping' ? 'Stopped' : 'Exited';
    phase = getAssistantStackLifecycle().phase === 'stopping' ? 'stopped' : 'working';
    progress = getAssistantStackLifecycle().phase === 'stopping' ? PROGRESS.stopped : 0.3;
    state = getAssistantStackLifecycle().phase === 'stopping' ? 'done' : 'working';
  } else if (stateRaw.includes('created')) {
    text = 'Created';
    phase = 'created';
    progress = PROGRESS.created;
    state = 'working';
  } else if (stateRaw.includes('restarting') || stateRaw.includes('starting')) {
    text = 'Starting…';
    phase = 'starting';
    progress = PROGRESS.starting;
    state = 'working';
  }

  return services.map((s) => {
    if (s.containerName !== container) return s;
    if (s.state === 'done' && state === 'working') return s;
    return mergeServiceProgress(
      s,
      {
        state,
        phase,
        statusText: text,
        progress,
      },
      `ps:${container}`
    );
  });
}

/** Every container of Boundary's Compose project, running or stopped. */
async function boundaryContainerIds(): Promise<string[]> {
  const runtime = await getContainerRuntime();
  const { stdout } = await runCli(
    runtime,
    ['ps', '-aq', '--filter', `label=com.docker.compose.project=${BOUNDARY_ASSISTANT_PROJECT_NAME}`],
    { timeout: 30_000 }
  );
  return stdout.split(/\s+/).filter(Boolean);
}

/** A kept container restarts in far less time than a new one takes to create and patch. */
export async function startKindBeforeUp(): Promise<StartKind> {
  if (isFirstRunStart()) return 'firstRun';
  try {
    return (await boundaryContainerIds()).length > 0 ? 'relaunch' : 'newContainers';
  } catch {
    return 'relaunch';
  }
}

/**
 * Stop and remove Boundary's stack containers before its tree is replaced, so nothing
 * keeps writing into data/ while it moves. Goes by the Compose project label rather than
 * the compose files, which may not parse with the old tree and the new overlay together.
 */
export async function stopBoundaryContainersForUpgrade(): Promise<void> {
  const runtime = await getContainerRuntime();
  const ids = await boundaryContainerIds();
  if (ids.length === 0) return;
  await runCli(runtime, ['stop', '-t', '10', ...ids], { timeout: ASSISTANT_STACK_DOWN_TIMEOUT_MS });
  await runCli(runtime, ['rm', '-f', ...ids], { timeout: 60_000 });
}

/**
 * Write Boundary's HERMES_TERMINAL_BACKEND into .env. Compose gets it from the process
 * environment either way; this keeps the stack's own scripts in step.
 */
export async function pinTerminalBackendInProjectEnv(files: StackFiles, env: ProjectEnv): Promise<void> {
  if (!(await files.exists('stack', '.env'))) return;
  await env.set({ HERMES_TERMINAL_BACKEND: BOUNDARY_HERMES_TERMINAL_BACKEND });
}

/**
 * Write the host ports the stack's own scripts and Boundary's add-on clients read from `.env`.
 * Compose gets them from the process environment; `scripts/detector.sh` and the writing
 * check's detector client read `DETECTOR_PORT` from `.env` (stack v0.3.14).
 */
export async function pinHostPortsInProjectEnv(files: StackFiles, ports: AssistantStackPorts): Promise<void> {
  if (!(await files.exists('stack', '.env'))) return;
  await writeStackEnvValues(files, 'stack', '.env', { DETECTOR_PORT: String(ports.detector) });
}

/** Best-effort prune of dangling volumes labeled for this Compose project. */
async function pruneBoundaryAssistantVolumes(): Promise<void> {
  try {
    const runtime = await getContainerRuntime();
    await runCli(
      runtime,
      [
        'volume',
        'prune',
        '--filter',
        `label=com.docker.compose.project=${BOUNDARY_ASSISTANT_PROJECT_NAME}`,
        '-f',
      ],
      { timeout: 60_000 }
    );
  } catch {
    /* must not block quit */
  }
}

/**
 * First-boot Hermes home: non-interactive setup + drop stub gateway profiles so
 * hermes-api-bootstrap can clone them cleanly.
 *
 * Bare `hermes setup --non-interactive` exits 0 without writing config.yaml when
 * there is no TTY (Docker `compose run`). `--reset` materializes defaults; safe
 * only for Boundary-owned userData installs — never against a local checkout.
 */
export async function prepareHermesHome(dataRoot: string): Promise<void> {
  const localMode = isLocalAssistantStackMode();
  if (!localMode) {
    await removeIncompleteHermesProfiles(dataRoot);
  }

  if (hermesConfigExists(dataRoot)) {
    return;
  }

  if (localMode) {
    throw new Error(
      'Hermes config.yaml is missing under the local assistant data directory. ' +
        'Run setup from your sovereign-agent-stack checkout (or start the stack there) ' +
        `before using bun run dev:local-stack. ${APP_NAME} will not run hermes setup --reset ` +
        'against a local checkout.'
    );
  }

  const hermesServices = getAssistantStackLifecycle().services.map((s) =>
    s.containerName === 'boundary-hermes'
      ? mergeServiceProgress(
          s,
          {
            state: 'working',
            phase: 'configuring',
            statusText: 'Configuring…',
            progress: Math.max(s.progress, 0.35),
          },
          'hermesInit:configuring'
        )
      : s
  );
  emitStage('hermesInit', 'Initializing Hermes (non-interactive reset)…', {
    services: hermesServices,
  });

  const stopHeartbeat = startElapsedHeartbeat(
    (message) => emitProgress(message),
    'Initializing Hermes'
  );
  try {
    await runBoundaryCompose(
      [
        '--profile',
        HERMES_SETUP_COMPOSE_PROFILE,
        'run',
        '--rm',
        '--no-deps',
        '--entrypoint',
        'hermes',
        'hermes',
        'setup',
        '--non-interactive',
        '--reset',
      ],
      { timeout: 180_000 }
    );
  } finally {
    stopHeartbeat();
  }

  // Drop anonymous volumes left by the one-shot setup container.
  emitProgress('Cleaning up setup volumes…');
  await pruneBoundaryAssistantVolumes();

  if (!hermesConfigExists(dataRoot)) {
    throw new Error(
      `Hermes setup did not create config.yaml under ${APP_NAME} assistant data. Re-run Setup or reset the assistant stack and try again.`
    );
  }
}

/** Compose projects outside Boundary's own with running containers from the local checkout. */
export async function findLiveForeignProjects(): Promise<{ root: string; projects: string[] }> {
  const { root } = tryResolveAssistantRoot();
  if (!root) return { root: '', projects: [] };
  try {
    const runtime = await getContainerRuntime();
    const { stdout } = await runCli(runtime, LIVE_STACK_PS_ARGS, { timeout: 30_000 });
    return { root, projects: liveForeignProjectsAt(root, stdout) };
  } catch {
    return { root, projects: [] };
  }
}

/** COMPOSE_PROFILES for Boundary's compose calls: `boundaryComposeProfileList`, comma-joined. */
export async function boundaryComposeProfilesCsv(): Promise<string> {
  return boundaryComposeProfileList(await addonComposeProfiles()).join(',');
}

/** The Mac's IANA zone, e.g. `America/Los_Angeles`; UTC when it can't be read. */
function hostTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}
