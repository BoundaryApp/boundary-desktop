import type { IpcResult } from '../ipc/result';
import type { CatalogSlotId } from '../providerCatalog';

/** Chat override may only name a visible provider (Phase 2): local, OpenRouter or a catalog slot. */
export type ChatInferenceProvider = 'local' | 'openrouter' | CatalogSlotId;

export type InferenceProvenance =
  | 'chat-override'
  | 'project-default'
  | 'app-default';

/** Project pin: inherit app default, or pin a visible provider (+ optional model). */
export type ProjectInferenceMode = 'inherit' | ChatInferenceProvider;

export interface ProjectInferencePin {
  mode: ProjectInferenceMode;
  modelId?: string;
  /** The project is private: every chat in it obeys the privacy lock (ADR 0033 §4). */
  privacyLocalOnly?: boolean;
  /**
   * The private project lets its pools use level B providers, below Pool settings' private
   * minimum (confidential inference spec decision 10). Only meaningful while `privacyLocalOnly`.
   */
  allowConfidentialLevelB?: boolean;
  /** Tried in order when the pinned provider doesn't answer (ADR 0033). Ignored while inheriting. */
  fallbacks?: import('./inferenceChain').InferenceChainEntry[];
}

export interface SessionInferenceOverride {
  provider: ChatInferenceProvider;
  modelId: string;
  /** Tried in order when the override doesn't answer (ADR 0033). */
  fallbacks?: import('./inferenceChain').InferenceChainEntry[];
}

export interface SessionInferenceMark {
  id: string;
  at: string;
  /**
   * `fell-back`: a turn was answered by a later entry of the inference chain (ADR 0033 §3).
   * `recovered`: the chain's first entry answered again after a `fell-back`.
   */
  kind: 'switched' | 'fell-back' | 'recovered';
  /** `peer`: a model shared in a Circle (ADR 0034). */
  provider: ChatInferenceProvider | 'peer';
  modelId: string;
  /** Who shared the model, when `provider` is `peer` and they are still in the Circle. */
  sharedBy?: { person: string; circle: string };
}

/**
 * A turn a confidential pool answered, and which provider (ADR 0047, confidential inference spec
 * decision 9). Dated from the turn's start. Ids, names and the level only: no message text.
 */
export interface PoolServedTurn {
  at: string;
  /**
   * The `startedAt` of the turn's `TurnWindow`, so a reply is matched to this record through its
   * window, never by time alone. Null when the turn had no window.
   */
  windowStartedAt: string | null;
  /** The pool's canonical model id. */
  modelId: string;
  providerId: string;
  /** The provider's catalog name when the turn ran. */
  providerName: string;
  level: import('./confidential').TrustLevel;
  /** Why `level` was below the provider's catalog level when the turn ran; absent when it wasn't. */
  levelCapReason?: import('./confidential').LevelCapReason;
  /** Why the chat moved to this provider on this turn; null when it stayed. */
  moved: import('./confidential').PoolMoveReason | null;
  /**
   * More than one provider answered the turn's requests (a room wake runs several agents), so
   * the provider above is only the last request's.
   */
  mixedProviders: boolean;
}

/**
 * When one of a chat's turns ran: from the send reaching main to the turn ending (ISO). Times only.
 * `endedAt` is null while the turn runs. A send that never ran a turn ends at its start.
 */
export interface TurnWindow {
  startedAt: string;
  endedAt: string | null;
}

export interface ResolvedSessionInference {
  /** A confidential pool only as the app default's first entry; `modelId` is then its canonical id. */
  slot: import('./inferenceChain').InferenceChainSlot;
  modelId: string;
  /** For `peer`, the shared model's own label (ADR 0036). */
  providerDisplayName: string;
  /** Which shared model, when `slot` is `peer`. */
  peer?: import('@boundary/circles/shared').PeerModelRef;
  provenance: InferenceProvenance;
  configured: boolean;
  health?: import('./onboarding').LlmSlotHealth;
  needsRestart: boolean;
  /** The fallbacks of the level that supplied this; levels are not merged (ADR 0033 §1). */
  fallbacks?: import('./inferenceChain').InferenceChainEntry[];
  /** The chat's project is private. Set on chat snapshots. */
  privacyLocked?: boolean;
  /** The chat's project is private and its chain has no private model, so a send is refused. */
  privacyRefused?: boolean;
  /**
   * The lowest provider level the private project's pools may use, as main plans its chat. Set
   * with `privacyLocked` while confidential pools are on, so the chip ranks pools the same way.
   */
  projectFloor?: import('./confidential').TrustLevel;
  /**
   * Set with `privacyRefused` when the chain lists a pool no added provider qualifies for at
   * `projectFloor`: each one and why, for the chat's stop (confidential inference spec decision 10).
   */
  poolStop?: import('./confidentialState').PoolStop;
}

export interface HermesSessionInferencePayload {
  sessionId: string;
}

export interface HermesSessionInferenceSetPayload {
  sessionId: string;
  provider: ChatInferenceProvider;
  modelId: string;
  /** Omitted keeps the chat's current fallbacks. */
  fallbacks?: import('./inferenceChain').InferenceChainEntry[];
}

export type HermesSessionInferenceResult = IpcResult<{
  override: SessionInferenceOverride | null;
  resolved: ResolvedSessionInference | null;
  marks: SessionInferenceMark[];
  /** Turns a confidential pool answered, oldest first. */
  poolTurns: PoolServedTurn[];
  /** When each of the chat's turns ran, oldest first, whatever answered it. */
  turnWindows: TurnWindow[];
}>;
