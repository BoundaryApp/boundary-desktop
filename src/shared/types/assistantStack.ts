import type { StartupDownload } from '../startupDownload';
import type { StartTiming } from '../startupTiming';
import type { IpcResult } from '../ipc/result';

export type AssistantStackIsolationMode = 'default-ports' | 'offset-ports';

export interface AssistantStackPorts {
  gateway: number;
  apiServer: number;
  dashboard: number;
  webui: number;
  searxng: number;
  lightrag: number;
  neo4jHttp: number;
  neo4jBolt: number;
  opencode: number;
  gptResearcher: number;
  n8n: number;
  /** llm-proxy admin API (loopback only); inference stays on the compose network. */
  llmProxyAdmin: number;
  /** AI text detector add-on (`DETECTOR_PORT`, loopback only); bound only while it's on. */
  detector: number;
}

export type AssistantStackPortKey = keyof AssistantStackPorts;

export interface AssistantUiServiceCard {
  id: string;
  title: string;
  description: string;
  portKey: AssistantStackPortKey;
  path: string;
  url: string;
}

/** The stack Boundary's Hermes records belong to: a local checkout or the managed install. */
export interface AssistantStackIdentityInfo {
  kind: 'managed' | 'local';
  root: string;
}

export interface AssistantStackStatus {
  projectName: string;
  assistantRoot: string | null;
  /** Which stack this session is bound to; local while developing against a checkout. */
  stack?: AssistantStackIdentityInfo;
  assistantRootError?: string;
  dataDir: string | null;
  overlayPath: string | null;
  ports: AssistantStackPorts;
  isolationMode: AssistantStackIsolationMode;
  apiBaseUrl: string;
  healthUrl: string;
  setupComplete: boolean;
  ready: boolean;
  lastError?: string;
  /**
   * Browser-openable UI services with resolved localhost URLs. n8n, LightRAG and Neo4j open from
   * their add-on pages instead.
   */
  uiServices: AssistantUiServiceCard[];
  /** n8n, LightRAG and Neo4j, which open from their add-on pages. */
  addonServices: AssistantUiServiceCard[];
}

export type EnsureAssistantStackResult = IpcResult<{
  status: AssistantStackStatus;
}>;

export interface LastAppliedLlm {
  slot: import('./inferenceChain').InferenceChainSlot;
  endpointUrl: string;
  modelId: string;
  /** Context window the model server reported for it, when it said. */
  contextLength?: number;
  /** llm-proxy was pointed at the inference router for a chain (ADR 0033). */
  routed?: boolean;
  /**
   * The routed chain listed this model and nothing else, so `contextLength` is the model's own and
   * not a smaller fallback's. Absent in older stores.
   */
  alone?: boolean;
  /**
   * Hermes's stale-stream timeout, in seconds, sized for the chain's slowest entry. Absent in
   * older stores. The next start gives it to the bootstrap, which can't see the chain.
   */
  staleTimeoutS?: number;
  appliedAt: string;
}

export interface ApplyAssistantLlmResult extends IpcResult {
  /** Stopped by the caller's signal before the restart; the stack may need putting back. */
  cancelled?: boolean;
}

/** What an apply is doing, for a caller that shows progress. */
export type HermesApplyStage = 'applying' | 'restarting' | 'starting';

export type StopAssistantStackResult = IpcResult;

export type AssistantStackServiceProgressState =
  | 'pending'
  | 'working'
  | 'done'
  | 'error';

/**
 * What a service card is doing, set wherever its text is written. Code decides from this, never
 * from `statusText`, which is for display only (`isServiceCardActive`, assistantStackLifecycle.ts).
 * `working` is a step with no finer name (a compose line the lifecycle doesn't classify).
 */
export type AssistantStackServicePhase =
  | 'idle'
  | 'queued'
  | 'cached'
  | 'waiting'
  | 'waitingToStart'
  | 'pulling'
  | 'pulled'
  | 'creating'
  | 'created'
  | 'starting'
  | 'started'
  | 'configuring'
  | 'health'
  | 'healthy'
  | 'ready'
  | 'stopping'
  | 'stopped'
  | 'working'
  | 'failed';

export interface AssistantStackServiceProgress {
  id: string;
  containerName: string;
  title: string;
  state: AssistantStackServiceProgressState;
  phase: AssistantStackServicePhase;
  /** For display only; see `phase`. */
  statusText: string;
  /** 0–1 fill for left-to-right progress UI. */
  progress: number;
}

export type AssistantStackLifecyclePhase =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'stopping'
  | 'stopped'
  | 'error';

/** Coarse bring-up stages shown while per-service cards may be idle. */
export type AssistantStackLifecycleStage =
  | 'idle'
  | 'provision'
  /** The bundled container engine's system is being updated (docs/updates-plan.md decision 10). */
  | 'engineUpgrade'
  | 'hostSetup'
  | 'hermesInit'
  | 'compose'
  | 'health'
  | 'configureLlm'
  | 'ready'
  | 'error';

export type AssistantStackErrorKind = 'remote' | 'engine';

export interface AssistantStackLifecycleSnapshot {
  phase: AssistantStackLifecyclePhase;
  /** Current coarse stage within starting/ready/error. */
  stage?: AssistantStackLifecycleStage;
  /** Epoch ms when the current stage began. */
  stageStartedAt?: number;
  /** Epoch ms of the last lifecycle update (heartbeat or real progress). */
  updatedAt?: number;
  message?: string;
  services: AssistantStackServiceProgress[];
  error?: string;
  /**
   * What kind of failure `error` is, when the start-up screen offers more than **Try again** for
   * it: `remote` for a stack on another computer that couldn't be opened or didn't answer,
   * `engine` for a container engine on this computer that couldn't start.
   */
  errorKind?: AssistantStackErrorKind;
  /** Image bytes pulled so far in this start (ADR 0029); absent until a pull reports sizes. */
  download?: StartupDownload;
  /** This start's milestones and what earlier starts took (ADR 0029); set while starting. */
  startTiming?: StartTiming;
  /**
   * Set while `ready` when the connection to a stack on another computer dropped and Boundary is
   * reconnecting. `reason` is why the last attempt failed (an SSH stack selection failure), null
   * before the first.
   */
  link?: AssistantStackLinkGap;
}

/** A dropped connection to a stack on another computer, while Boundary reconnects. */
export interface AssistantStackLinkGap {
  state: 'reconnecting';
  /** `user@host`, as the stack location names it. */
  host: string;
  /** When the connection dropped (ms since the epoch). */
  since: number;
  attempts: number;
  reason: string | null;
}

/** One entry an upgrade hook reported (`needs_user` or `notice` in the stack's `upgrades/lib.sh`). */
export interface StackUpgradeMessage {
  message: string;
  /** The release whose upgrade hook reported it. */
  version: string;
}

/** A `needs_user` entry; `id` is the hook's name for it, such as `twenty-crm-init`. */
export interface StackUpgradeNeed extends StackUpgradeMessage {
  id: string;
}

/** What the stack's upgrade hooks left for the user after the last pin move on this computer. */
export interface LocalStackUpgradeResult {
  from: string;
  to: string;
  /** ISO time the hooks finished. */
  at: string;
  needsUser: StackUpgradeNeed[];
  notices: StackUpgradeMessage[];
}

/** The `needs_user` id Boundary can act on: v0.3.18's `crm init --rotate` after Twenty v2.60.3. */
export const TWENTY_CRM_INIT_NEED = 'twenty-crm-init';

/** The `needs_user` id for v0.3.19's local web vault CA, which must cover `vaultwarden.localhost`. */
export const BITWARDEN_LOCAL_CA_NEED = 'bitwarden-local-ca';
