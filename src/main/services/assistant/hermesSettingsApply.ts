/**
 * Hermes's settings for the chosen model and Boundary's host bridge: the desired config per profile, and the single-flight apply that writes it, pushes keys to the LLM proxy and restarts Hermes when a start-up setting changed.
 */
import { APP_NAME } from '../../../shared/buildIdentity';
import { HERMES_CONFIG_PROFILES } from '../../../shared/assistantStackConstants';
import { boundaryComposeProfileArgs } from '../addons/addonComposeState';
import type { InferenceChainSlot } from '../../../shared/types/inferenceChain';
import type { ApplyAssistantLlmResult, HermesApplyStage, AssistantStackLifecycleSnapshot } from '../../../shared/types/assistantStack';
import { classifyInferenceSlot, getLlmConnection } from '../onboarding/OpenAiOnboardingStore';
import { getAppDefaultSlot, getAppSharedModel } from '../inference/appInferenceChoice';
import { applyLlmConnectionToProjectFiles } from './applyLlmToProjectEnv';
import { refreshOpenCodeConfig } from './coding/openCodeConfigRefresh';
import { readStackEnv } from './stackEnv';
import { redactSecrets } from '../secrets/redact';
import { getStoredAssistantPorts, getLastAppliedLlm, setLastAppliedLlm } from './AssistantStackStore';
import { isLocalAssistantStackMode } from './localStackMode';
import { hasStackCapability } from '../stackHost/capabilities';
import { tryResolveAssistantRoot } from './resolveAssistantRoot';
import { getStackEndpoints, getStackFiles, stackFilesAt } from '../stackHost/activeStack';
import type { StackFiles } from '../stackHost/types';
import {
  LLM_PROXY_CLIENT_BASE_URL,
  LLM_PROXY_PLACEHOLDER_KEY,
  pushLlmProxyUpstream,
  readLlmProxyAdminToken,
  type LlmProxyStatus,
  type LlmProxyTarget,
  type LlmProxyUpstream,
} from './llmProxyAdmin';
import { keepLlmProxyUpstream, noteLlmProxyPushed } from './llmProxyKeyKeeper';
import { hermesStaleTimeoutFor, staleTimeoutOverride } from './hermesStreamTimeout';
import {
  hermesMaxTokensFor,
  hermesProfileLimitSets,
  lookupModelContextLength,
  type HermesProfileLimits,
} from './hermesProfileLimits';
import { BOUNDARY_PLATFORM_HINT, BOUNDARY_PLATFORM_HINT_KEY } from './hermesPlatformHint';
import { listStoredAgents } from './hermes/hermesAgentStore';
import { agentMcpEnvPlan, codingToolsKeepaliveSets, defaultMcpServerEntries, staleAgentMcpEntries } from './hermesAgentMcpServers';
import { readHermesProfileConfig, type DesiredHermesProfile } from './hermesConfigApply';
import { runOwedCronFence } from './hermesCronFence';
import { getMacCalendarAccount } from './calendar/calendarStore';
import { calendarReadToolsEntries, MAC_CALENDAR_SERVER, MCP_READ_TOOLS_OVERLAY, macCalendarUrlSets } from './calendar/calendarModel';
import { rewriteLlmUrlForContainer } from './rewriteLlmUrlForContainer';
import {
  planAppInferenceChain,
  poolConnection,
  sharedModelConnection,
  type ChainPlan,
} from '../inference/inferenceChainService';
import { loneModelRouting } from '../inference/localGate';
import type { RouterChain } from '../inference/router/chainRouter';
import {
  ensureInferenceRouterForStack,
  HERMES_ROUTER_PROVIDER_KEY,
  HERMES_ROUTER_SESSION_HEADER,
  inferenceRouterProxyUrl,
  noteInferenceRouterPushed,
  setInferenceRouterChain,
} from '../inference/inferenceRouterService';
import { persistDebugLog } from '../../persistDebugLog';
import { notifyHermesReplaced } from './hermesLifecycle';
import { ensureHostBridgeStarted, type HostBridgeEndpoints } from '../hostBridge/hostBridgeService';
import { hostBridgeWakeAccepted } from '../hostBridge/bridgeReadiness';
import { refreshCredentialClientFiles } from '../hostBridge/credentialClientFiles';
import {
  ensureHostBridgeToken,
  getHostBridgeBrowserSettings,
  isHostBridgeAgentStopped,
} from '../hostBridge/hostBridgeStore';
import { wakeHermesMcpServer } from '../hostBridge/hermesWake';
import { resolveApiServerKey, resolveHermesStackEndpoints } from './hermes/hermesEndpoints';
import {
  HERMES_BRIDGE_SERVER_KEY,
  HERMES_PINNED_TOOLS_KEY,
  HERMES_SAVE_TOOL_NAME,
  hostBridgeCdpUrl,
  profileGetsBoundaryBrowser,
  hostBridgeHermesConfigSets,
  writeHostBridgeTokensToProfiles,
} from '../hostBridge/hermesProvision';
import {
  readHermesProfileEnv,
  removeEnvValuesFromProfiles,
  writeEnvValuesToProfiles,
} from './hermes/hermesProfilePaths';
import { errorText, errorName } from '../../../shared/utils/errorText';
import {
  currentOrSeededServices,
  emitProgress,
  emitStage,
  errorSnapshot,
  getAssistantStackLifecycle,
  readySnapshot,
  setLifecycle,
} from './stackLifecycle';
import { isAssistantStackReady, runBoundaryCompose, waitUntilAssistantHealthy } from './stackCompose';
import {
  writeHermesConfig,
  type HermesConfigTarget,
} from './hermesConfigWrite';
import { getAssistantStackAccess, projectEnvAt, runLiveLocalStackCompose } from './stackAccess';
import {
  restartHermesService,
} from './stackStop';
import { HermesApplyQueue, type ApplyRun } from './hermesApplyQueue';
import { isFeatureFlagOn } from '../../featureFlags';
import { FINISH_STEP_HERMES_NAME, PROPOSE_PLAN_HERMES_NAME } from '../../../shared/stepPlans';
import type { IpcResult } from '../../../shared/ipc/result';
import { APP_RULES_SKILL_DIR, APP_RULES_SKILL_NAME, syncAppRulesSkillOrWarn } from './hermes/appRulesSkill';
import { migrateAgentSouls } from './hermes/agentSoul';

const STEP_PLAN_PINS: Array<[string, string]> = [
  [HERMES_PINNED_TOOLS_KEY, PROPOSE_PLAN_HERMES_NAME],
  [HERMES_PINNED_TOOLS_KEY, FINISH_STEP_HERMES_NAME],
];

/**
 * The stack this session talks to, as a write target. Compose is looked up when the write runs,
 * which is only when something differs.
 */
function hermesTargetAt(files: StackFiles): HermesConfigTarget {
  return { files, composeWithInput: (...args) => getAssistantStackAccess().composeWithInput(...args) };
}

/**
 * Host bridge (ADR 0027): start it and put its tokens in each profile's `.env`. Returns the
 * bridge, or null when it can't start, and whether a `.env` changed, which Hermes reads at
 * start-up. Never throws: without a bridge Hermes keeps its old entry, whose calls fail until a
 * later launch provisions a working one. While the user has access stopped no bridge runs, but
 * the `.env` still gets the stored tokens, which Stop agent rotated, so turning access back on
 * needs no restart.
 */
async function provisionHostBridgeTokens(
  files: StackFiles,
  profiles: readonly string[]
): Promise<{ bridge: HostBridgeEndpoints | null; envChanged: boolean }> {
  // Containers on a host without callbacks can't reach a bridge here, so Hermes gets no tokens.
  if (!hasStackCapability('hostCallbacks')) return { bridge: null, envChanged: false };
  try {
    const bridge = isHostBridgeAgentStopped() ? null : await ensureHostBridgeStarted();
    const tokens = bridge
      ? { mcp: bridge.mcpToken, browser: bridge.browserToken }
      : { mcp: await ensureHostBridgeToken('mcp'), browser: await ensureHostBridgeToken('browser') };
    const env = await writeHostBridgeTokensToProfiles(files, profiles, tokens);
    // The Bitwarden broker's files for the relay (ADR 0065): the add-on may have been set up since the bridge started.
    if (bridge) await refreshCredentialClientFiles();
    return { bridge, envChanged: env.changed };
  } catch (error) {
    persistDebugLog('assistant-stack', 'host bridge not provisioned into Hermes', {
      error: errorText(error),
    });
    return { bridge: null, envChanged: false };
  }
}

/** Each agent's parsed `config.yaml`, as `readHermesProfileConfig` gives it. */
export type AgentConfigs = Readonly<Record<string, Record<string, unknown> | null | undefined>>;

async function readAgentConfigs(files: StackFiles, agents: readonly string[]): Promise<AgentConfigs> {
  const out: Record<string, Record<string, unknown> | null | undefined> = {};
  for (const agent of agents) out[agent] = await readHermesProfileConfig(files, agent);
  return out;
}

/**
 * Copy into each agent's `.env` the default profile's values for the `${VAR}`s that the MCP
 * entries agents get from it reference (`todos-main` sends `Bearer ${TODOS_MAIN_KEY}`), since
 * Hermes resolves them from the agent's own `.env`, and drop the names only its stale entries used
 * (`TODOS_KEY` after the move to list stores). `agentConfigs` are the agents' configs before the
 * stale entries were removed; read now when not given. Names only reach the log. Never throws.
 */
export async function copyAgentMcpEnv(
  files: StackFiles,
  agents: readonly string[],
  agentConfigs?: AgentConfigs
): Promise<{ changed: boolean }> {
  if (agents.length === 0) return { changed: false };
  try {
    const defaultConfig = await readHermesProfileConfig(files, '');
    const defaultEnv = await readHermesProfileEnv(files, '');
    const configs = agentConfigs ?? (await readAgentConfigs(files, agents));
    let changed = false;
    const names = new Set<string>();
    const dropped = new Set<string>();
    for (const agent of agents) {
      const plan = agentMcpEnvPlan(defaultConfig, defaultEnv, configs[agent]);
      Object.keys(plan.values).forEach((n) => names.add(n));
      plan.drop.forEach((n) => dropped.add(n));
      if ((await writeEnvValuesToProfiles(files, [agent], plan.values)).changed) changed = true;
      if ((await removeEnvValuesFromProfiles(files, [agent], plan.drop)).changed) changed = true;
    }
    persistDebugLog('assistant-stack', 'agent MCP env', { names: [...names], dropped: [...dropped], changed });
    return { changed };
  } catch (error) {
    persistDebugLog('assistant-stack', 'agent MCP env not written', {
      error: errorName(error),
    });
    return { changed: false };
  }
}

/**
 * The bridge's entries to wake: `boundary` always, and `calendar-mac` while an agent has access to
 * the Mac's calendars, since that entry also points at the bridge.
 */
export function hostBridgeWakeServers(macProfiles: ReadonlySet<string> = macCalendarProfiles()): string[] {
  return macProfiles.size > 0 ? [HERMES_BRIDGE_SERVER_KEY, MAC_CALENDAR_SERVER] : [HERMES_BRIDGE_SERVER_KEY];
}

/**
 * Once Hermes serves again, ask it to reconnect to the bridge's entries now rather than on their
 * parked timer (ADR 0027). Best effort: an older stack answers 404 and Hermes's own retry still
 * works. Only the `boundary` entry's answer counts as the bridge's wake.
 */
async function wakeHermesForHostBridge(): Promise<void> {
  const { apiBaseUrl } = resolveHermesStackEndpoints();
  const apiKey = await resolveApiServerKey();
  for (const server of hostBridgeWakeServers()) {
    const result = await wakeHermesMcpServer({ apiBaseUrl, apiKey, server });
    persistDebugLog('assistant-stack', 'host bridge wake', { server, ...result });
    if (server === HERMES_BRIDGE_SERVER_KEY && result.outcome === 'woken') hostBridgeWakeAccepted();
  }
}

/**
 * Boundary's browser URL for `profile`'s `browser.cdp_url` when the user has it on, else ''
 * (clear Boundary's URL; a developer's own `cdp_url` is left alone). `api-server` always gets ''.
 */
function hermesBrowserCdpUrl(bridge: HostBridgeEndpoints, profile: string): string {
  return getHostBridgeBrowserSettings().enabled && profileGetsBoundaryBrowser(profile)
    ? hostBridgeCdpUrl(bridge.browserPort)
    : '';
}

/** The stack's own profiles and the agents' (orchestrator included), which its bootstrap never saw. */
function allHermesProfiles(): string[] {
  return [...new Set<string>([...HERMES_CONFIG_PROFILES, ...agentProfileNames()])];
}

/**
 * What each profile should hold.
 *
 * - `modelId`: the model settings, as the stack's bootstrap (configure_model_proxy) and
 *   scripts/model-use.sh write them, into every profile. Absent in local-stack mode, where the
 *   developer's stack keeps its own.
 * - `limits`: into every profile that gets the model settings, and always into the agents',
 *   which the bootstrap never sizes. Null when there's no model to size them from.
 * - The platform hint: the default profile, where room turns and the built-in agent run, and
 *   every agent. Local-stack mode writes it too: Hermes reads it only for Boundary's sessions.
 * - The default profile's chosen MCP servers: every agent.
 * - The host bridge entry: every profile. Boundary's browser: every profile but `api-server`.
 * - The `calendar-mac` entry's url, so it follows the bridge to a new port: the profiles in
 *   `macCalendarProfiles`, whose agents have access to the Mac's calendars and so have the entry.
 * - `read_tools` on each `calendar-<slug>` entry the default profile or an agent's profile already
 *   has, when `mcpReadTools` says the stack honours the key (CR 0059 R1), so calendars connected
 *   before Boundary wrote it stop asking before reads.
 */
export function desiredHermesConfig(input: {
  profiles: readonly string[];
  agents: readonly string[];
  modelId?: string;
  limits: HermesProfileLimits | null;
  defaultConfig: Record<string, unknown> | null | undefined;
  bridge: HostBridgeEndpoints | null;
  /**
   * llm-proxy talks to the inference router, so Hermes sends it the session header (ADR 0033
   * §7). When false, profiles in `routerEntryProfiles` get the header turned off; others are
   * left alone so a stack that never routed isn't rewritten.
   */
  routed?: boolean;
  routerEntryProfiles?: ReadonlySet<string>;
  macCalendarProfiles?: ReadonlySet<string>;
  /** The agents' configs, to find the copied entries the default profile no longer has. */
  agentConfigs?: AgentConfigs;
  /** The stack has the `read_tools` overlay (v0.3.24). */
  mcpReadTools?: boolean;
  /** Step plans are switched on, so their tools are listed directly too. */
  stepPlans?: boolean;
}): DesiredHermesProfile[] {
  const mcpEntries = defaultMcpServerEntries(input.defaultConfig);
  return input.profiles.map((profile) => {
    const browserCdpUrl = input.bridge ? hermesBrowserCdpUrl(input.bridge, profile) : undefined;
    const agent = input.agents.includes(profile);
    const set: Array<[string, string]> = [];
    let setIfUnset: Array<[string, string]> = [];
    if (input.modelId) {
      set.push(
        ['model.provider', 'custom'],
        ['model.base_url', LLM_PROXY_CLIENT_BASE_URL],
        ['model.default', input.modelId],
        ['model.model', input.modelId],
        // Overwrites the real key that earlier Boundary versions stored in each profile.
        ['model.api_key', LLM_PROXY_PLACEHOLDER_KEY],
        // Hermes's defaults. Earlier Boundary versions forced both on, which makes weaker or
        // quantized models fake tool calls in text more often (stack docs/hermes.md).
        ['agent.tool_use_enforcement', 'auto'],
        ['agent.execution_guidance', 'auto']
      );
    }
    if (input.limits && (input.modelId || agent)) {
      // The bootstrap writes the same stale timeout when the stack comes up (`staleTimeoutEnv`).
      const limits = hermesProfileLimitSets(input.limits);
      set.push(...limits.set);
      setIfUnset = limits.setIfUnset;
    }
    if (agent || profile === '') {
      set.push([BOUNDARY_PLATFORM_HINT_KEY, BOUNDARY_PLATFORM_HINT]);
      // Hermes stages each skill_manage call until the owner presses Save on the chat's card
      // (CR 0055). Checked with _validate_config_key. Not on `browser` or `api-server`, whose
      // chats have no card to approve from.
      set.push(['skills.write_approval', 'true']);
    }
    if (profile === '') set.push(...codingToolsKeepaliveSets(input.defaultConfig));
    if (input.bridge) {
      set.push(...hostBridgeHermesConfigSets(input.bridge.mcpPort));
      if (input.macCalendarProfiles?.has(profile)) set.push(...macCalendarUrlSets(input.bridge.mcpPort));
    }
    const entries: Array<[string, unknown]> = agent ? [...mcpEntries] : [];
    const ownConfig = profile === '' ? input.defaultConfig : agent ? input.agentConfigs?.[profile] : undefined;
    if (input.mcpReadTools && ownConfig) entries.push(...calendarReadToolsEntries(ownConfig.mcp_servers));
    const removeEntries = agent ? staleAgentMcpEntries(input.agentConfigs?.[profile], input.defaultConfig) : [];
    if (input.modelId && (input.routed || input.routerEntryProfiles?.has(profile))) {
      entries.push([
        HERMES_ROUTER_PROVIDER_KEY,
        {
          base_url: LLM_PROXY_CLIENT_BASE_URL,
          api_key: LLM_PROXY_PLACEHOLDER_KEY,
          session_affinity_header: input.routed ? HERMES_ROUTER_SESSION_HEADER : '',
        },
      ]);
    }
    return {
      profile,
      set,
      setIfUnset,
      entries,
      ...(removeEntries.length ? { removeEntries } : {}),
      // The stack's bootstrap gives the default profile its skills folder; Boundary's own agent
      // profiles need it for write-in-voice (ADR 0056 §9). The default profile and the agents pin
      // the app's rules skill (ADR 0075). Both keys checked with _validate_config_key. The pinned
      // tools key is the stack's, and Hermes's validator doesn't know it.
      ...(agent || profile === ''
        ? {
            listIncludes: [
              ...(agent ? ([['skills.external_dirs', '/opt/skills']] as Array<[string, string]>) : []),
              ['skills.external_dirs', APP_RULES_SKILL_DIR],
              ['skills.auto_load', APP_RULES_SKILL_NAME],
              // Listed directly, beside Hermes's own `write_file`; the skill says which to use.
              [HERMES_PINNED_TOOLS_KEY, HERMES_SAVE_TOOL_NAME],
              ...(input.stepPlans ? STEP_PLAN_PINS : []),
            ] as Array<[string, string]>,
          }
        : {}),
      ...(browserCdpUrl !== undefined ? { browserCdpUrl } : {}),
    };
  });
}

/** After the user changes Boundary's browser settings: apply them to a running Hermes. */
export async function applyHostBridgeBrowserToHermes(): Promise<IpcResult> {
  try {
    if (!(await isAssistantStackReady())) {
      return { success: true }; // The next start provisions it.
    }
    const bridge = await ensureHostBridgeStarted();
    // Hermes reads `cdp_url` on every browser call, so this needs no restart.
    await writeHermesConfig(
      hermesTargetAt(getStackFiles()),
      allHermesProfiles().map(
        (profile): DesiredHermesProfile => ({ profile, set: [], browserCdpUrl: hermesBrowserCdpUrl(bridge, profile) })
      ),
      { required: HERMES_CONFIG_PROFILES }
    );
    return { success: true };
  } catch (error) {
    return { success: false, error: errorText(error) };
  }
}

type LlmConnectionRequest =
  | {
      endpointUrl: string;
      apiKey: string;
      modelId: string;
      slot?: InferenceChainSlot;
      /** The chain to serve; absent means this connection alone (ADR 0033). */
      plan?: ChainPlan;
    }
  | undefined;

/**
 * Settings were written that Hermes reads at start-up, but its restart didn't finish. The diff
 * finds nothing left to write, so this makes the next apply restart anyway.
 */
let hermesRestartPending = false;

let hermesRestarting = false;

/**
 * A cancelled apply wrote settings and stopped before its restart, so the running Hermes never
 * read them. Putting the same settings back then needs no restart; anything else does.
 */
let hermesSettingsUnread = false;

const applyQueue = new HermesApplyQueue<LlmConnectionRequest>(applyLlmConnectionOnce);

/**
 * Push Boundary's verified LLM connection into all Hermes profiles inside the Boundary stack.
 * One apply runs at a time. A request made during one runs once after it, with the latest
 * connection asked for; every caller waiting on it gets that run's result.
 *
 * `showProgress` (start-up only) reports stages on the lifecycle, which keeps the start-up
 * screen up, and ends in `ready` or `error`. Without it the apply leaves the lifecycle alone,
 * so a re-apply on a running stack (new bridge tokens, a provider switch) doesn't replace the
 * app with the start-up screen; the caller shows any error.
 *
 * `onRestart` fires when the run this call waits on decides Hermes must restart. Most applies don't.
 * `onStage` reports the run's stages for a caller showing progress. `signal` cancels the run: the
 * latest request owns the queued run, so a later request without one makes it uncancellable.
 */
export function applyLlmConnectionToHermes(
  connection?: LlmConnectionRequest,
  {
    showProgress = false,
    onRestart,
    onStage,
    signal,
    restoresRunningHermes = false,
  }: {
    showProgress?: boolean;
    onRestart?: () => void;
    onStage?: (stage: HermesApplyStage) => void;
    signal?: AbortSignal;
    restoresRunningHermes?: boolean;
  } = {}
): Promise<ApplyAssistantLlmResult> {
  return applyQueue.request(connection, {
    showProgress,
    onRestart: onRestart ? [onRestart] : [],
    onStage: onStage ? [onStage] : [],
    signal,
    restoresRunningHermes,
  });
}

/**
 * Wait out any apply, so a turn doesn't start while Hermes restarts or on a model being replaced.
 * `onRestart` fires if the run going now restarts Hermes, at once if it already is.
 */
export async function settleHermesApply(onRestart?: () => void): Promise<void> {
  await applyQueue.settle(onRestart, hermesRestarting);
}

async function applyLlmConnectionOnce(
  connection: LlmConnectionRequest,
  { showProgress, onRestart, onStage, signal, restoresRunningHermes }: ApplyRun
): Promise<ApplyAssistantLlmResult> {
  const reportStage = (applyStage: HermesApplyStage) => {
    for (const listener of onStage) listener(applyStage);
  };
  // Metadata only: how long each step took, for the debug log.
  const stepsMs: Record<string, number> = {};
  let stepStartedAt = Date.now();
  const stepDone = (name: string) => {
    const now = Date.now();
    stepsMs[name] = now - stepStartedAt;
    stepStartedAt = now;
  };
  const stage = (message: string) => {
    if (showProgress) emitStage('configureLlm', message);
  };
  const progress = (message: string) => {
    if (showProgress) emitProgress(message);
  };
  const report = (snapshot: AssistantStackLifecycleSnapshot) => {
    if (showProgress) setLifecycle(snapshot);
  };
  const reportReady = async (local: boolean) =>
    report(
      readySnapshot(
        local ? 'Local stack ready (LLM env files updated when present).' : 'Assistant stack is ready.',
        await currentOrSeededServices()
      )
    );
  let apiKey: string | undefined;
  try {
    if (signal?.aborted) return { success: false, cancelled: true };
    const { llm, appShared } = await connectionToApply(connection);
    apiKey = llm?.apiKey;
    if (!llm?.endpointUrl || !llm.apiKey || !llm.modelId) {
      return { success: false, error: 'No configured LLM connection to apply.' };
    }
    const slot =
      connection?.slot ??
      (appShared ? (appShared.slot === 'confidential' ? 'confidential' : 'peer') : getAppDefaultSlot()) ??
      classifyInferenceSlot({ endpointUrl: llm.endpointUrl });

    if (!(await isAssistantStackReady())) {
      return { success: false, error: 'Assistant stack is not ready.' };
    }

    const local = isLocalAssistantStackMode();
    // A chat send passes its plan; start-up and Settings serve the app default's chain.
    const plan = connection
      ? (connection.plan ?? { kind: 'direct' as const })
      : await planAppInferenceChain(loneModelRouting());
    // A shared model or pool is reached only through the router.
    const routedOnly = slot === 'peer' || slot === 'confidential';
    if (routedOnly && (local || plan.kind !== 'routed')) {
      // Nothing can serve yet. The stack is still up, and a send plans again and says why.
      persistDebugLog('assistant-stack', 'Shared model not applied', { slot, local, plan: plan.kind });
      await reportReady(local);
      return { success: true };
    }
    const routed = !local && plan.kind === 'routed' ? plan : null;
    // An offer that doesn't say leaves nothing to ask: a shared model or pool has no address of its own.
    const contextLength =
      routed?.chain.contextLength ?? (routedOnly ? undefined : await lookupModelContextLength(llm));
    stepDone('prepare');
    // The last point where nothing has changed yet. Everything after it changes the stack.
    if (signal?.aborted) return { success: false, cancelled: true };
    reportStage('applying');
    const { root } = tryResolveAssistantRoot();
    if (root) {
      stage(`Updating project .env and OpenCode for ${APP_NAME} LLM…`);
      const { openCodeConfigChanged } = await applyLlmConnectionToProjectFiles(
        stackFilesAt(root),
        projectEnvAt(root),
        { endpointUrl: llm.endpointUrl, apiKey: llm.apiKey, modelId: llm.modelId },
        { localStack: local }
      );
      // A local checkout's containers are the developer's.
      if (!local) await refreshOpenCodeConfig(stackFilesAt(root), openCodeConfigChanged);
    }

    const upstreamUrl = rewriteLlmUrlForContainer(llm.endpointUrl);
    setInferenceRouterChain(routed?.chain ?? null);

    if (!local) {
      stage('Updating the model proxy…');
      await pushToLlmProxy(root, { routed: Boolean(routed), upstreamUrl, apiKey: llm.apiKey });
    }

    stepDone('proxy');
    stage('Configuring Hermes inference endpoint…');
    const staleTimeoutS = hermesStaleTimeoutFor(
      routed ? rewriteLlmUrlForContainer(routed.slowestUrl) : upstreamUrl
    );
    const { written, envChanged } = await writeSettingsForModel({
      local,
      modelId: llm.modelId,
      staleTimeoutS,
      contextLength,
      routed: Boolean(routed),
    });
    stepDone('settings');
    // A new agent profile got `boundary` and the default profile's servers (CR 0036).
    await runOwedCronFence();
    stepDone('cronFence');
    // The last point before the restart, which can't be stopped once it starts.
    if (signal?.aborted) {
      hermesSettingsUnread ||= written.restart;
      hermesRestartPending ||= envChanged;
      return { success: false, cancelled: true };
    }
    const restart = hermesNeedsRestart({
      wroteStartupSettings: written.restart,
      envChanged,
      restoresRunningHermes,
      settingsUnread: hermesSettingsUnread,
      restartPending: hermesRestartPending,
    });
    hermesSettingsUnread = false;
    if (restart) {
      // Set before the listeners run, so a settle they start sees the restart.
      hermesRestartPending = true;
      hermesRestarting = true;
      for (const listener of onRestart) listener();
      reportStage('restarting');
      progress(`Restarting Hermes to apply ${APP_NAME}’s settings…`);
      const failed = await restartHermesForSettings(local, { reportStage, stepDone, report });
      if (failed) return failed;
    }
    persistDebugLog('assistant-stack', 'Hermes settings applied', {
      profiles: written.profiles,
      envChanged,
      restarted: restart,
      stepsMs,
    });
    if (local) {
      progress('Local stack mode: kept Hermes model settings (live stack keeps its runtime config).');
    }
    void wakeHermesForHostBridge();

    await reportReady(local);

    rememberLastApplied(slot, llm.endpointUrl, llm.modelId, contextLength, routed?.chain ?? null, staleTimeoutS);
    return { success: true };
  } catch (error) {
    const message = redactSecrets(errorText(error), [
      apiKey,
    ]);
    // Without this the UI stays on the last progress line (often the health wait) forever.
    report(errorSnapshot(message, { services: getAssistantStackLifecycle().services }));
    return { success: false, error: message };
  }
}

/**
 * The connection an apply writes: the one asked for, else the app's shared model or pool, else
 * the stored connection. `appShared` is the shared model used, if any.
 */
async function connectionToApply(connection: LlmConnectionRequest) {
  // A shared model or pool has no connection of its own; the store keeps it apart from the slots.
  const appShared = connection ? null : getAppSharedModel();
  const llm =
    connection ??
    (appShared
      ? appShared.slot === 'confidential'
        ? poolConnection(appShared.modelId?.trim() ?? '')
        : sharedModelConnection(appShared.modelId ?? '')
      : await getLlmConnection());
  return { llm, appShared };
}

/**
 * The real endpoint and key go to llm-proxy, in memory only, on every apply (ADR 0026).
 * Everything inside the stack talks to the proxy with a placeholder key. A chain sends the proxy
 * to the router instead, which holds the real keys (ADR 0033 §5). A failed push recreates the
 * proxy and tries again; after that the keeper keeps trying while Boundary runs.
 */
async function pushToLlmProxy(
  root: string | null,
  options: { routed: boolean; upstreamUrl: string; apiKey: string }
): Promise<void> {
  const router = options.routed ? await ensureInferenceRouterForStack() : null;
  const upstream: LlmProxyUpstream = router
    ? { url: inferenceRouterProxyUrl(router.port), apiKey: router.token }
    : { url: options.upstreamUrl, apiKey: options.apiKey };
  keepLlmProxyUpstream(() => llmProxyTarget(root), upstream);
  let proxied = await pushLlmConnectionToProxy(root, upstream);
  if (proxied.status) noteLlmProxyPushed(proxied.status);
  // The keeper pushes the same upstream again if this one fails, so the router counts as pushed.
  if (router) noteInferenceRouterPushed(router.port);
  if (proxied.ok) return;
  persistDebugLog('assistant-stack', 'llm-proxy push failed; recreating it', {
    error: proxied.error,
  });
  await runBoundaryCompose(
    [...(await boundaryComposeProfileArgs()), 'up', '-d', '--no-deps', 'llm-proxy'],
    { timeout: 120_000 }
  );
  proxied = await pushLlmConnectionToProxy(root, upstream, LLM_PROXY_PUSH_RETRY.attempts);
  if (proxied.status) noteLlmProxyPushed(proxied.status);
  if (!proxied.ok) {
    persistDebugLog('assistant-stack', 'llm-proxy push failed after recreate', {
      error: proxied.error,
    });
  }
}

/**
 * Host bridge tokens and agent MCP env into the profiles, then every profile's settings for the
 * model. `envChanged` is true when a profile's `.env` changed, which Hermes reads only at start.
 */
async function writeSettingsForModel(options: {
  local: boolean;
  modelId: string;
  staleTimeoutS: number;
  contextLength: number | undefined;
  routed: boolean;
}): Promise<{ written: { restart: boolean; profiles: string[] }; envChanged: boolean }> {
  const files = getStackFiles();
  const profiles = allHermesProfiles();
  const provisioned = await provisionHostBridgeTokens(files, profiles);
  const { bridge } = provisioned;
  const agentConfigs = await readAgentConfigs(files, agentProfileNames());
  const agentEnv = await copyAgentMcpEnv(files, agentProfileNames(), agentConfigs);
  const envChanged = provisioned.envChanged || agentEnv.changed;
  // Before the config names it. A failed write is logged and the apply goes on (Hermes skips a
  // missing auto_load skill).
  await syncAppRulesSkillOrWarn(files);
  await migrateAgentSouls(files, agentProfileNames());
  // The developer's own stack keeps its model settings (local-stack mode); its agents'
  // profiles are Boundary's, so they still get the limits and MCP servers.
  const routerEntryProfiles = new Set<string>();
  for (const profile of profiles) {
    if (hasHermesRouterEntry(await readHermesProfileConfig(files, profile))) routerEntryProfiles.add(profile);
  }
  const written = await writeHermesConfig(
    hermesTargetAt(files),
    desiredHermesConfig({
      stepPlans: isFeatureFlagOn('BOUNDARY_STEP_PLANS'),
      profiles,
      agents: agentProfileNames(),
      modelId: options.local ? undefined : options.modelId,
      limits: await profileLimitsFor(files, options.staleTimeoutS, options.contextLength),
      defaultConfig: await readHermesProfileConfig(files, ''),
      bridge,
      routed: options.routed,
      routerEntryProfiles,
      macCalendarProfiles: macCalendarProfiles(),
      agentConfigs,
      mcpReadTools: await files.exists('stack', MCP_READ_TOOLS_OVERLAY).catch(() => false),
    }),
    { required: options.local ? [] : HERMES_CONFIG_PROFILES }
  );
  return { written, envChanged };
}

/**
 * Whether Hermes must restart after an apply. Settings Hermes reads at start-up need one, as does
 * a profile `.env` change or a restart an earlier apply didn't finish (`restartPending`).
 * `settingsUnread` is an earlier cancelled apply's start-up settings the running Hermes never
 * read: they need a restart now, unless this apply restores what Hermes started with.
 */
export function hermesNeedsRestart(input: {
  wroteStartupSettings: boolean;
  envChanged: boolean;
  restoresRunningHermes: boolean;
  settingsUnread: boolean;
  restartPending: boolean;
}): boolean {
  const settingsNeedRestart =
    input.restoresRunningHermes && input.settingsUnread ? false : input.wroteStartupSettings || input.settingsUnread;
  return settingsNeedRestart || input.envChanged || input.restartPending;
}

/**
 * Restarts Hermes and waits for it to serve, then clears `hermesRestartPending` and
 * `hermesRestarting` (the caller sets both first). Until Hermes serves, the next apply restarts
 * again. On a managed stack a failure throws; on a local stack it is reported
 * and returned as the apply's result. Null when Hermes came back.
 */
async function restartHermesForSettings(
  local: boolean,
  hooks: {
    reportStage: (stage: HermesApplyStage) => void;
    stepDone: (name: string) => void;
    report: (snapshot: AssistantStackLifecycleSnapshot) => void;
  }
): Promise<ApplyAssistantLlmResult | null> {
  try {
    if (local) await runLiveLocalStackCompose(['restart', 'hermes'], { timeout: 120_000 });
    else await restartHermesService();
    notifyHermesReplaced('settings-restart');
    hooks.stepDone('restart');
    hooks.reportStage('starting');
    // A stack with many profiles and plugins can take over two minutes to serve again after
    // a restart, so this uses the full stack-start budget.
    await waitUntilAssistantHealthy(getStoredAssistantPorts());
    hooks.stepDone('health');
    hermesRestartPending = false;
    return null;
  } catch (error) {
    if (!local) throw error;
    const message = `Hermes didn't come back after restarting for ${APP_NAME}'s settings: ${errorText(error)}`;
    hooks.report(errorSnapshot(message, { services: getAssistantStackLifecycle().services }));
    return { success: false, error: message };
  } finally {
    hermesRestarting = false;
  }
}

/** Retries for a push right after recreating the proxy, while it starts. */
export const LLM_PROXY_PUSH_RETRY = { attempts: 10, delayMs: 1_000 };

async function llmProxyTarget(root: string | null): Promise<LlmProxyTarget | null> {
  const token = root ? await readLlmProxyAdminToken(stackFilesAt(root)) : null;
  return token ? { baseUrl: getStackEndpoints().url('llmProxyAdmin'), token } : null;
}

/** Send the upstream to llm-proxy's admin API (chat and LightRAG routes). */
async function pushLlmConnectionToProxy(
  root: string | null,
  upstream: LlmProxyUpstream,
  attempts = 1
): Promise<{ ok: boolean; error?: string; status?: LlmProxyStatus }> {
  const target = await llmProxyTarget(root);
  if (!target) return { ok: false, error: 'LLM_PROXY_ADMIN_TOKEN is not set in the stack .env' };
  let error: string | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      await new Promise((resolve) => setTimeout(resolve, LLM_PROXY_PUSH_RETRY.delayMs));
    }
    const result = await pushLlmProxyUpstream(target, upstream);
    if ('status' in result) return { ok: true, status: result.status };
    error = result.error;
  }
  return { ok: false, error };
}

function rememberLastApplied(
  slot: InferenceChainSlot,
  endpointUrl: string,
  modelId: string,
  contextLength: number | undefined,
  chain: RouterChain | null,
  staleTimeoutS: number
): void {
  setLastAppliedLlm({
    slot,
    endpointUrl,
    modelId,
    ...(contextLength ? { contextLength } : {}),
    ...(chain ? { routed: true } : {}),
    ...(chain?.entries.length === 1 ? { alone: true } : {}),
    staleTimeoutS,
    appliedAt: new Date().toISOString(),
  });
}

/** A profile already holds Boundary's router provider entry, from an earlier routed apply. */
function hasHermesRouterEntry(config: Record<string, unknown> | null | undefined): boolean {
  const providers = config?.providers;
  return Boolean(
    providers && typeof providers === 'object' && HERMES_ROUTER_PROVIDER_KEY.split('.')[1] in providers
  );
}

/** Profiles whose agent has access to the Mac's calendars, and so a `calendar-mac` entry. */
function macCalendarProfiles(): Set<string> {
  const access = getMacCalendarAccount()?.access ?? {};
  return new Set(
    listStoredAgents()
      .filter((agent) => (access[agent.slug] ?? 'off') !== 'off')
      .map((agent) => (agent.builtIn ? '' : agent.slug))
  );
}

/** Profiles of the agents Boundary created (ADR 0010); the built-in one is the default profile. */
function agentProfileNames(): string[] {
  return listStoredAgents()
    .filter((agent) => !agent.builtIn)
    .map((agent) => agent.slug);
}

async function profileLimitsFor(
  files: StackFiles,
  staleTimeoutS: number,
  contextLength: number | undefined
): Promise<HermesProfileLimits> {
  const env = await readStackEnv(files, 'stack', '.env');
  return {
    staleTimeoutS: staleTimeoutOverride(env.HERMES_PROXY_STALE_TIMEOUT) ?? staleTimeoutS,
    maxTokens: hermesMaxTokensFor(env.HERMES_MAX_TOKENS),
    contextLength,
  };
}

/**
 * Set up a profile Boundary just created: the agent's share of {@link desiredHermesConfig}, in
 * one container run, without a restart. The limits need a model to size them from; without one
 * applied yet the first model change writes them.
 */
export async function setUpNewHermesProfile(profile: string): Promise<void> {
  if (!(await isAssistantStackReady())) return;
  const last = getLastAppliedLlm();
  const files = getStackFiles();
  const { bridge } = await provisionHostBridgeTokens(files, [profile]);
  await syncAppRulesSkillOrWarn(files);
  await writeHermesConfig(
    hermesTargetAt(files),
    desiredHermesConfig({
      stepPlans: isFeatureFlagOn('BOUNDARY_STEP_PLANS'),
      profiles: [profile],
      agents: [profile],
      limits: last
        ? await profileLimitsFor(
            files,
            last.staleTimeoutS ?? hermesStaleTimeoutFor(rewriteLlmUrlForContainer(last.endpointUrl)),
            last.contextLength
          )
        : null,
      defaultConfig: await readHermesProfileConfig(files, ''),
      bridge,
    }),
    { required: [profile] }
  );
  // A profile Hermes hasn't loaded yet, so it reads the new `.env` when it first serves it.
  await copyAgentMcpEnv(files, [profile]);
  await runOwedCronFence();
}

/**
 * After an add-on changed the default profile's MCP servers (Todo lists turned on, a list store
 * connected or disconnected): give every agent the chosen entries and the `.env` values they
 * reference, and remove the copied entries the default profile no longer has. Returns whether a file changed;
 * Hermes reads both when it restarts (the add-on's restart bar). Does nothing while the stack isn't ready.
 */
export async function syncAgentMcpServers(): Promise<{ changed: boolean }> {
  if (!(await isAssistantStackReady())) return { changed: false };
  const agents = agentProfileNames();
  if (agents.length === 0) return { changed: false };
  const files = getStackFiles();
  // Read before the write removes stale entries, so their `.env` names can go too.
  const agentConfigs = await readAgentConfigs(files, agents);
  const written = await writeHermesConfig(
    hermesTargetAt(files),
    desiredHermesConfig({
      stepPlans: isFeatureFlagOn('BOUNDARY_STEP_PLANS'),
      profiles: agents,
      agents,
      limits: null,
      defaultConfig: await readHermesProfileConfig(files, ''),
      bridge: null,
      agentConfigs,
    }),
    { required: [] }
  );
  const env = await copyAgentMcpEnv(files, agents, agentConfigs);
  await runOwedCronFence();
  return { changed: written.restart || env.changed };
}

/**
 * Step plans were switched on: list their tools directly in every profile now, not at the next
 * apply, so a chat opened after this has it. Hermes needs no restart for it. A stack that isn't
 * ready gets it from the apply when it starts.
 */
export async function pinStepPlanTools(): Promise<void> {
  if (!(await isAssistantStackReady())) return;
  await writeHermesConfig(
    hermesTargetAt(getStackFiles()),
    allHermesProfiles().map((profile): DesiredHermesProfile => ({
      profile,
      set: [],
      listIncludes: STEP_PLAN_PINS,
    })),
    { required: [] }
  );
}

/**
 * After an add-on stopped serving the agents (Todo lists turned off or removed): drop `names` from
 * every agent's `.env`, so Hermes refuses the copied entry at once rather than calling a stopped
 * server, and no token for deleted data stays behind. `alsoFor` adds names from an agent's own
 * `config.yaml`, such as the `${VAR}`s its copied entries use; nothing else is matched by pattern,
 * so a name the agent set for itself stays. Returns whether a file changed.
 */
export async function dropAgentMcpEnv(
  names: readonly string[],
  alsoFor?: (agentConfig: Record<string, unknown> | null | undefined) => string[]
): Promise<{ changed: boolean }> {
  const { root } = tryResolveAssistantRoot();
  if (!root) return { changed: false };
  const files = getStackFiles();
  let changed = false;
  for (const agent of agentProfileNames()) {
    const own = alsoFor ? alsoFor(await readHermesProfileConfig(files, agent)) : [];
    if ((await removeEnvValuesFromProfiles(files, [agent], [...new Set([...names, ...own])])).changed) changed = true;
  }
  return { changed };
}

export const settingsTestHooks = {
  /** The restart flags and the apply queue back to their values at import. */
  reset(): void {
    hermesRestartPending = false;
    hermesRestarting = false;
    hermesSettingsUnread = false;
    applyQueue.reset();
  },
  resetRestartPending(): void {
    hermesRestartPending = false;
  },
};
