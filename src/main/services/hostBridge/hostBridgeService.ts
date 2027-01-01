import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, utilityProcess, type UtilityProcess } from 'electron';
import { broadcast } from '../windows';
import { createFileLogger } from '../../../shared/utils/logger';
import { persistDebugLog } from '../../persistDebugLog';
import { denyAllHostBridgeApprovals, setHostBridgeApprovalSender } from './approvals';
import { wireApprovalTurns } from './approvalTurns';
import type { BridgeToMain, HostToolListing, MainToBridge } from './bridgeMessages';
import { appendAudit } from './auditLog';
import type { KeysRequestLine } from './keysProxy';
import type { IntegrationKeyBinding } from '../../../shared/types/integrationKeys';
import { registerBindingsSink, syncIntegrationKeys } from '../integrationKeys/integrationKeysService';
import { hasCalendarAccounts } from '../assistant/calendar/calendarStore';
import { getHermesGatewaySession } from '../assistant/hermes/hermesGatewaySession';
import type { ToolCallResult } from './mcpProtocol';
import type { HostToolDefinition } from './toolCatalog';
import type { BoundaryBrowserState } from '../../../shared/types/hostBridge';
import type { IpcResult } from '../../../shared/ipc/result';
import { browserRelayConfigFrom, findGoogleChrome, normalizeBrowserSettings, sitePolicyFrom } from './browserConfig';
import { DEFAULT_BLOCKED_SITES } from './cdpPolicy';
import {
  ensureHostBridgeToken,
  getHostBridgeBrowserSettings,
  getHostBridgePorts,
  isHostBridgeAgentStopped,
  rotateHostBridgeTokens,
  setHostBridgeAgentStopped,
  setHostBridgeBrowserSettings,
  setHostBridgePorts,
  type HostBridgeBrowserSettings,
} from './hostBridgeStore';
import { agentAppAccessEnabled } from './agentAppAccess';
import { executeHostTool } from './hostTools';
import { hostToolDeps } from './hostToolDeps';
import { stopUtilityProcess } from '../stopUtilityProcess';
import { HERMES_SESSION_IDLE_MS } from './hostToolsState';
import {
  beginBridgeRun,
  connectedHermesClients,
  endBridgeRun,
  idleHostToolsState,
  noteHermesClients,
  setHostToolsState,
} from './bridgeReadiness';
import { beginCredentialClient, credentialClientReady, endCredentialClient } from './credentialClientFiles';
import { APP_NAME } from '../../../shared/buildIdentity';
import { appFeatureFlags, isFeatureFlagOn } from '../../featureFlags';
import { watchSignupFlag } from './signupFlagWatch';
import { isHostRunListed, onHostAccessChange } from './hostAccess';
import { StackCapabilityMissing, hasStackCapability } from '../stackHost/capabilities';
import { errorText } from '../../../shared/utils/errorText';

/**
 * Runs the host bridge (ADR 0027): forks the utilityProcess that owns the loopback listeners,
 * hands it the tokens and preferred ports, and answers its tool calls. Main stays the authority
 * for grants, approvals and the audit log. The tools' dependencies are in hostToolDeps.ts, the
 * Hermes-client readiness in bridgeReadiness.ts and the credential client's files in
 * credentialClientFiles.ts.
 */

const log = createFileLogger(import.meta.url);

export interface HostBridgeEndpoints {
  mcpPort: number;
  browserPort: number;
  mcpToken: string;
  browserToken: string;
}

/** Bundled next to the main bundle as `hostBridge.js` (vite.hostBridge.config.ts). */
const BRIDGE_ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hostBridge.js');
const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 2_000;
const MAX_RESTARTS = 3;
const AGENT_STOPPED_MESSAGE =
  'Computer access is stopped. Turn it back on in Settings → Computer access.';
/** A bridge that ran this long before exiting was healthy: its exit starts the restart count over. */
const HEALTHY_RUN_MS = 60_000;

let child: UtilityProcess | null = null;
let ready: Promise<HostBridgeEndpoints> | null = null;
let stopping = false;
/** Set for good once Boundary starts quitting: nothing may start the bridge after that. */
let quitting = false;
/** While a test run has the bridge down on purpose; see `pauseHostBridge`. */
let paused = false;
let restarts = 0;

/** Calendar token → agent slug, kept here so a restarted bridge gets it too. */
let calendarTokens: Record<string, string> = {};
/** Integration keys for the `/keys/` route (ADR 0082), kept here so a restarted bridge gets them. */
let integrationKeyBindings: IntegrationKeyBinding[] = [];

/** Replies the bridge owes main, by request id (browser open / status). */
let nextRequestId = 1;
const pendingRequests = new Map<number, { resolve: (message: BridgeToMain) => void; reject: (err: Error) => void }>();

function post(target: UtilityProcess, message: MainToBridge): void {
  target.postMessage(message);
}

const STOPPED_RESULT: ToolCallResult = { content: [{ type: 'text', text: AGENT_STOPPED_MESSAGE }], isError: true };

/**
 * How the `/calendar` server answers (ADR 0027), registered by the calendar side so this module
 * doesn't import it. `call` never rejects.
 */
export interface CalendarRoute {
  call(agent: string, name: string, args: Record<string, unknown>): Promise<ToolCallResult>;
  list(agent: string): HostToolDefinition[];
}

let calendarRoute: CalendarRoute = {
  call: async () => ({ content: [{ type: 'text', text: 'The calendars on this Mac couldn’t answer.' }], isError: true }),
  list: () => [],
};

export function registerCalendarRoute(route: CalendarRoute): void {
  calendarRoute = route;
}

async function launch(): Promise<HostBridgeEndpoints> {
  setHostBridgeApprovalSender(broadcast);
  wireApprovalTurns();
  const mcpToken = await ensureHostBridgeToken('mcp');
  const browserToken = await ensureHostBridgeToken('browser');
  // Reading the tokens waits on the keychain; Boundary may have started quitting meanwhile.
  if (quitting) throw new Error(`${APP_NAME} is quitting.`);
  const preferred = getHostBridgePorts();

  const proc = utilityProcess.fork(BRIDGE_ENTRY, [], { serviceName: `${APP_NAME} Host Bridge` });
  child = proc;
  const credentials = beginCredentialClient((accepted) => {
    if (child === proc) post(proc, { type: 'credential-tokens', tokens: accepted });
  });

  return new Promise<HostBridgeEndpoints>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host bridge did not start in time.')), START_TIMEOUT_MS);
    let readyAt: number | null = null;

    proc.on('message', (message: BridgeToMain) => {
      switch (message.type) {
        case 'ready':
          clearTimeout(timer);
          readyAt = Date.now();
          setHostBridgePorts({ mcp: message.mcpPort, browser: message.browserPort });
          persistDebugLog('host-bridge', 'ready', { mcpPort: message.mcpPort, browserPort: message.browserPort });
          credentialClientReady(credentials, message.browserPort);
          // keys.env names the route's port, which may have changed (ADR 0082 §4).
          void syncIntegrationKeys().catch((error: unknown) =>
            persistDebugLog('host-bridge', 'integration keys sync failed', { error: errorText(error) })
          );
          beginBridgeRun();
          resolve({ mcpPort: message.mcpPort, browserPort: message.browserPort, mcpToken, browserToken });
          return;
        case 'hermes-clients':
          if (child === proc) noteHermesClients(message.count);
          return;
        case 'keys-request':
          auditKeysRequest(message.line);
          return;
        case 'start-failed':
          clearTimeout(timer);
          reject(new Error(`Host bridge failed to start: ${message.error}`));
          return;
        case 'tool-call':
          // A call that raced Stop agent: the bridge is on its way down.
          if (isHostBridgeAgentStopped()) {
            post(proc, { type: 'tool-result', id: message.id, result: STOPPED_RESULT });
            return;
          }
          void executeHostTool(message.name, message.args, hostToolDeps).then((result) => {
            if (child === proc) post(proc, { type: 'tool-result', id: message.id, result });
          });
          return;
        case 'calendar-tool-call':
          if (isHostBridgeAgentStopped()) {
            post(proc, { type: 'tool-result', id: message.id, result: STOPPED_RESULT });
            return;
          }
          void calendarRoute.call(message.agent, message.name, message.args).then((result) => {
            if (child === proc) post(proc, { type: 'tool-result', id: message.id, result });
          });
          return;
        case 'calendar-tool-list':
          post(proc, { type: 'calendar-tool-list-result', id: message.id, tools: calendarRoute.list(message.agent) });
          return;
        case 'browser-open-result':
        case 'browser-status-result': {
          const request = pendingRequests.get(message.id);
          pendingRequests.delete(message.id);
          request?.resolve(message);
          return;
        }
        case 'log':
          persistDebugLog('host-bridge', message.message, message.data ?? {});
          return;
        case 'stopped':
          return;
      }
    });

    proc.once('exit', (code) => {
      clearTimeout(timer);
      if (child === proc) {
        child = null;
        ready = null;
        endBridgeRun();
        void endCredentialClient('bridge exited', credentials);
        setHostToolsState(idleHostToolsState());
        // Requests went to this process; fail them now rather than at their timeouts.
        for (const request of pendingRequests.values()) request.reject(new Error('The host bridge stopped.'));
        pendingRequests.clear();
      }
      denyAllHostBridgeApprovals();
      if (stopping) return;
      if (readyAt !== null && Date.now() - readyAt >= HEALTHY_RUN_MS) restarts = 0;
      log('host bridge exited unexpectedly', { code });
      persistDebugLog('host-bridge', 'exited unexpectedly', { code, restarts });
      reject(new Error(`Host bridge exited (code ${code}).`));
      if (restarts < MAX_RESTARTS) {
        restarts += 1;
        setTimeout(() => void ensureHostBridgeStarted().catch(() => {
          /* logged in ensureHostBridgeStarted */
        }), 1_000 * restarts).unref();
      }
    });

    post(proc, {
      type: 'start',
      mcpToken,
      browserToken,
      credentialTokens: credentials.accepted,
      mcpPort: preferred.mcp,
      browserPort: preferred.browser,
      browser: browserRelayConfigFrom(getHostBridgeBrowserSettings()),
      listing: hostToolListing(),
      sessionIdleMs: HERMES_SESSION_IDLE_MS,
    });
    post(proc, { type: 'calendar-tokens', tokens: calendarTokens });
    post(proc, { type: 'integration-keys', bindings: integrationKeyBindings });
  });
}

/** One `/keys/` request in the audit log (ADR 0082 §5): never the path, query, headers or bodies. */
function auditKeysRequest(line: KeysRequestLine): void {
  const { name, host, method, bytesIn, bytesOut, refused } = line;
  appendAudit({
    tool: 'integration_key',
    decision: refused ? 'denied' : 'allowed',
    args: { name, host, method, bytesIn, bytesOut, ...(refused ? { refused } : {}) },
    outcome: String(line.status),
  });
}

/** Replace the bridge's integration keys. Only their placeholders open `/keys/`. */
export function setIntegrationKeyBindings(bindings: IntegrationKeyBinding[]): void {
  integrationKeyBindings = [...bindings];
  if (child) post(child, { type: 'integration-keys', bindings: integrationKeyBindings });
}

registerBindingsSink(setIntegrationKeyBindings);

/**
 * Replace the bridge's calendar tokens (token → agent slug). Only these open `/calendar`, and
 * each call is answered for the agent its token belongs to.
 */
export function setCalendarTokens(tokens: Record<string, string>): void {
  calendarTokens = { ...tokens };
  if (child) post(child, { type: 'calendar-tokens', tokens: calendarTokens });
}

function hostToolListing(): HostToolListing {
  return {
    offerCalendarSetup: !hasCalendarAccounts(),
    providerSignup: isFeatureFlagOn('BOUNDARY_PROVIDER_SIGNUP'),
    agentAppAccess: agentAppAccessEnabled(process.env, app.isPackaged),
    hostRun: isHostRunListed(),
    stepPlans: isFeatureFlagOn('BOUNDARY_STEP_PLANS'),
  };
}

/**
 * Bring the running bridge's tool list in line with the calendars. Call it before the
 * `reload.mcp` that follows a connect or removal: Hermes lists the tools again as it reconnects.
 */
export function syncHostToolListing(): void {
  if (child) post(child, { type: 'tool-listing', listing: hostToolListing() });
}

let signupFlagWatched = false;

/**
 * Once per process: a change to the sign-up or step plans flag, or to the host access level or its feature flag,
 * updates the listing, and reloads Hermes's tools if it is connected.
 */
function ensureSignupFlagWatched(): void {
  if (signupFlagWatched) return;
  signupFlagWatched = true;
  const watched = [
    { isOn: () => isFeatureFlagOn('BOUNDARY_PROVIDER_SIGNUP'), onChange: (listener: () => void) => appFeatureFlags().onChange(listener), label: 'sign-up tool' },
    { isOn: () => isFeatureFlagOn('BOUNDARY_STEP_PLANS'), onChange: (listener: () => void) => appFeatureFlags().onChange(listener), label: 'step plan tools' },
    { isOn: isHostRunListed, onChange: onHostAccessChange, label: 'host_run' },
  ];
  for (const { isOn, onChange, label } of watched) {
    watchSignupFlag({
      isOn,
      onFlagChange: onChange,
      syncListing: syncHostToolListing,
      hermesClients: connectedHermesClients,
      reload: () => getHermesGatewaySession().reloadMcp(),
      label,
      log: (message, data) => persistDebugLog('host-bridge', message, data),
    });
  }
}

/** Start the bridge once; later calls share the same startup. */
export function ensureHostBridgeStarted(): Promise<HostBridgeEndpoints> {
  if (quitting) return Promise.reject(new Error(`${APP_NAME} is quitting.`));
  if (paused) return Promise.reject(new Error('The host bridge is paused.'));
  // Containers on a host without callbacks can't reach a bridge on this machine.
  if (!hasStackCapability('hostCallbacks')) return Promise.reject(new StackCapabilityMissing('hostCallbacks'));
  if (isHostBridgeAgentStopped()) return Promise.reject(new Error(AGENT_STOPPED_MESSAGE));
  if (!ready) {
    stopping = false;
    ensureSignupFlagWatched();
    ready = launch();
    ready.catch((err: unknown) => {
      log('host bridge start failed', err);
      persistDebugLog('host-bridge', 'start failed', { error: errorText(err) });
      ready = null;
    });
  }
  return ready;
}

/** Stop the bridge for good (Boundary is quitting). */
export async function stopHostBridge(): Promise<void> {
  quitting = true;
  await shutDown();
}

/**
 * Take the bridge down as a closed Boundary would, and keep it down until `resumeHostBridge`. Unlike
 * Stop agent it keeps the tokens and ports, stores nothing and leaves Hermes alone. For test runs.
 */
export async function pauseHostBridge(): Promise<void> {
  paused = true;
  await shutDown();
}

/** End a pause; the bridge comes back with the tokens and ports it had. */
export function resumeHostBridge(): Promise<HostBridgeEndpoints> {
  paused = false;
  return ensureHostBridgeStarted();
}

/** End the running bridge and keep it from restarting itself. */
async function shutDown(reason?: string): Promise<void> {
  stopping = true;
  denyAllHostBridgeApprovals();
  const proc = child;
  child = null;
  ready = null;
  endBridgeRun();
  setHostToolsState(idleHostToolsState());
  const files = endCredentialClient('bridge stopped');
  if (!proc) return files;
  await files;
  await stopUtilityProcess(proc, () => post(proc, { type: 'stop', reason }), STOP_TIMEOUT_MS);
}

export interface HostBridgeAgentState {
  stopped: boolean;
  /** Set when access was turned back on but the bridge didn't start. */
  error?: string;
  /** Set when the bridge started but Hermes didn't get its tokens. */
  hermesError?: string;
}

/**
 * Puts the bridge's current tokens into Hermes. `ipcHandlers` passes the stack's apply path:
 * it writes every profile's `.env` and `browser.cdp_url`, restarts Hermes when a `.env` changed
 * (Hermes reads it only at start-up), and then wakes Hermes so it reconnects to the bridge at
 * once rather than on its 15 s parked retry.
 */
export type ProvisionHermes = () => Promise<IpcResult>;

const ROTATING_MESSAGE = `${APP_NAME} is restarting its tools with new tokens. Try again in a moment.`;

export function getHostBridgeAgentState(): HostBridgeAgentState {
  return { stopped: isHostBridgeAgentStopped() };
}

/**
 * Stop agent (ADR 0027 §7): end the bridge, which closes its MCP listener and the browser relay
 * (and Boundary's Chrome with it), deny open approvals, and answer calls still in flight with an
 * error. Hermes then finds nothing listening for its host tools and browser. The choice is
 * stored, so the bridge stays down across launches until `resumeHostBridgeAgent`.
 *
 * Both tokens are then replaced, so the stopped bridge's never work again. Hermes gets the new
 * ones in the background now, while it has nothing to reach: the `.env` change restarts it, and
 * turning access back on needs no restart.
 */
export async function stopHostBridgeAgent(provisionHermes: ProvisionHermes): Promise<HostBridgeAgentState> {
  setHostBridgeAgentStopped(true);
  persistDebugLog('host-bridge', 'agent stopped by the user', {});
  await shutDown(AGENT_STOPPED_MESSAGE);
  rotateHostBridgeTokens();
  void provisionHermes().then((result) => {
    if (!result.success) persistDebugLog('host-bridge', 'new tokens not provisioned into Hermes', { error: result.error });
  });
  return getHostBridgeAgentState();
}

/**
 * Turn computer access back on: start a bridge with the tokens Stop agent made, then run the
 * apply, which writes them into Hermes if the stop couldn't (the stack was down) and wakes it.
 */
export async function resumeHostBridgeAgent(provisionHermes: ProvisionHermes): Promise<HostBridgeAgentState> {
  setHostBridgeAgentStopped(false);
  setHostToolsState('off');
  persistDebugLog('host-bridge', 'agent access turned back on', {});
  try {
    await ensureHostBridgeStarted();
  } catch (err) {
    return { ...getHostBridgeAgentState(), error: errorText(err) };
  }
  const hermes = await provisionHermes();
  return hermes.success ? getHostBridgeAgentState() : { ...getHostBridgeAgentState(), hermesError: hermes.error };
}

/**
 * Rotate tokens (ADR 0027 §3): replace both tokens, replace the running bridge so the old ones
 * stop working at once, and put the new ones into every Hermes profile. While access is stopped
 * no bridge runs, so only Hermes is updated.
 */
export async function rotateHostBridgeAgentTokens(provisionHermes: ProvisionHermes): Promise<IpcResult> {
  rotateHostBridgeTokens();
  persistDebugLog('host-bridge', 'tokens rotated by the user', {});
  if (!isHostBridgeAgentStopped()) {
    await shutDown(ROTATING_MESSAGE);
    try {
      await ensureHostBridgeStarted();
    } catch (err) {
      const message = errorText(err);
      return { success: false, error: `The new tokens are saved, but ${APP_NAME}’s tools didn’t start: ${message}` };
    }
  }
  const hermes = await provisionHermes();
  return hermes.success
    ? { success: true }
    : { success: false, error: `Hermes didn’t get the new tokens: ${hermes.error ?? 'unknown error'}` };
}

/**
 * Ask the bridge something and wait for its answer. Only `start: true` may start a bridge that
 * isn't running; a status poll must never (it once relaunched the bridge mid-quit).
 */
async function requestBridge<T extends BridgeToMain>(
  build: (id: number) => MainToBridge,
  timeoutMs: number,
  { start }: { start: boolean }
): Promise<T> {
  if (start) await ensureHostBridgeStarted();
  const proc = child;
  if (!proc) throw new Error('The host bridge is not running.');
  const id = nextRequestId++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error('The host bridge did not answer.'));
    }, timeoutMs);
    pendingRequests.set(id, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message as T);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    post(proc, build(id));
  });
}

export async function getBoundaryBrowserState(): Promise<BoundaryBrowserState> {
  const settings = getHostBridgeBrowserSettings();
  const base = {
    settings,
    effectiveBlocked: sitePolicyFrom(settings).blocked,
    defaultBlocked: [...DEFAULT_BLOCKED_SITES],
    chromeInstalled: Boolean(findGoogleChrome()),
  };
  try {
    const status = await requestBridge<Extract<BridgeToMain, { type: 'browser-status-result' }>>(
      (id) => ({ type: 'browser-status', id }),
      5_000,
      { start: false }
    );
    return { ...base, running: status.running, clients: status.clients };
  } catch {
    return { ...base, running: false, clients: 0 };
  }
}

/** Save the settings and apply them to the running bridge. Hermes's own config is the caller's job. */
export async function updateBoundaryBrowserSettings(next: HostBridgeBrowserSettings): Promise<HostBridgeBrowserSettings> {
  const settings = normalizeBrowserSettings(next);
  setHostBridgeBrowserSettings(settings);
  if (child) post(child, { type: 'browser-config', browser: browserRelayConfigFrom(settings) });
  return settings;
}

/**
 * The person sent a chat message, so the agent may start Boundary's Chrome again after the person
 * quit it. Does nothing while the bridge isn't running.
 */
export function allowBoundaryBrowserRelaunch(): void {
  if (child) post(child, { type: 'browser-allow-relaunch' });
}

/** Start Boundary's Chrome (if needed) and show a window, so the user can sign in to sites. */
export async function openBoundaryBrowser(): Promise<void> {
  const reply = await requestBridge<Extract<BridgeToMain, { type: 'browser-open-result' }>>(
    (id) => ({ type: 'browser-open', id }),
    30_000,
    { start: true }
  );
  if (reply.error) throw new Error(reply.error);
}
