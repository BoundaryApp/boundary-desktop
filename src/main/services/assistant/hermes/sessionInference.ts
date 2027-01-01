import { randomUUID } from 'node:crypto';
import { inferenceSlotLabel, isVisibleChatProvider } from '../../../../shared/inferenceDisplay';
import { modelRouteZone, type ModelRoute } from '../../../../shared/boundaryZones';
import type { WordsServed } from '../../../../shared/chatCrossingLedger';
import { isLoopbackUrl } from '../../../../shared/utils/endpointUrl';
import {
  meetsLevel,
  projectConfidentialFloor,
  type TrustLevel,
} from '../../../../shared/types/confidential';
import type { InferenceChainEntry, InferenceChainEntryState } from '../../../../shared/types/inferenceChain';
import type { InferenceSlotId } from '../../../../shared/types/onboarding';
import type { HermesChatStartErrorCode, RepliesAtOnce } from '../../../../shared/types/hermesChat';
import type {
  HermesSessionInferenceResult,
  HermesSessionInferenceSetPayload,
  ResolvedSessionInference,
  TurnWindow,
} from '../../../../shared/types/inference';
import { THIS_HOST } from '../../../thisHost';
import { probeSlotHealth } from '../../onboarding/probeSlotHealth';
import { getSlotLlmConnection } from '../../onboarding/OpenAiOnboardingStore';
import { keepChainFallbacks } from '../../inference/appInferenceChoice';
import { applyLlmConnectionToHermes, settleHermesApply } from '../AssistantStackService';
import { getLastAppliedLlm, llmFingerprintsMatch } from '../AssistantStackStore';
import { sharedModelFacts, sharedProviderNames } from '@boundary/circles/main';
import {
  chainPoolSettings,
  chainPoolsEnabled,
  planInferenceChain,
  poolConnection,
  poolProviderLabel,
  sharedModelConnection,
} from '../../inference/inferenceChainService';
import { hermesStaleTimeoutFor } from '../hermesStreamTimeout';
import { isLocalAssistantStackMode } from '../localStackMode';
import {
  clearSessionRouterChain,
  inferenceRouterPushed,
  latestInferenceRouterServed,
  moveSessionRouterChain,
  sameRouterChain,
  sessionRouterChain,
  setInferenceRouterChain,
  setRouterChatGuard,
  setSessionRouterChain,
  takeInferenceRouterPoolTurn,
  type RouterPoolTurn,
} from '../../inference/inferenceRouterService';
import {
  isCloudSlot,
  isLoneCloud,
  isLoneLocal,
  loneModelRouting,
  soleAppliedModel,
  type LoneRouting,
} from '../../inference/localGate';
import type { RouterChain, RouterServed } from '../../inference/router/chainRouter';
import {
  appendPoolServedTurn,
  appendSessionInferenceMark,
  appendSessionTurnWindow,
  clearSessionInference,
  closeSessionTurnWindow,
  getSessionBranch,
  getSessionInference,
  getStoredSessionAlias,
  listPoolServedTurns,
  listSessionInferenceMarks,
  listSessionTurnWindows,
  recordSessionWordsCrossing,
  setSessionInference,
  type StoredTurnWindow,
} from './hermesAgentStore';
import { resolveSessionInference, sessionPrivacyLocked, sessionProjectPin } from './resolveSessionInference';
import {
  forgetChatSent,
  listSubmittedTurns,
  noteChatSent,
  notePoolFloorSent,
  poolFloorSent,
  recentChatsFor,
} from './hermesRunningTurns';
import { isRemoteStackLocation } from '../../stackHost/stackHostLocation';
import { admittedTurns, type TurnNeed, type TurnPlace } from './workloadScheduler';
import { localTurnServer } from './workloadLimits';

/**
 * The lowest provider level a private chat's pools may use: its project's, from Pool settings and
 * Allow level B. Undefined for a chat that isn't private, or while pools are off.
 */
function sessionPoolFloor(sessionId: string | null | undefined, privacyLocked: boolean): TrustLevel | undefined {
  const settings = privacyLocked ? chainPoolSettings() : null;
  return settings ? projectConfidentialFloor(sessionProjectPin(sessionId), settings) : undefined;
}

/**
 * The cloud provider a local-unreachable send names: the chain's first cloud entry, or
 * OpenRouter when the chain lists none.
 */
function firstCloudLabel(fallbacks: InferenceChainEntry[]): string {
  const cloud = fallbacks.find((entry) => entry.slot !== 'local' && isVisibleChatProvider(entry.slot));
  return inferenceSlotLabel(cloud?.slot ?? 'openrouter');
}

/** The level's whole chain, cut by the lock: the one answer the send and the chip both use. */
async function planResolved(
  resolved: ResolvedSessionInference,
  privacyLocked: boolean,
  projectFloor: TrustLevel | undefined,
  routing: LoneRouting = loneModelRouting()
) {
  // The level that supplied the model supplies the whole chain (ADR 0033 §1).
  const fallbacks = resolved.fallbacks ?? [];
  // A pool or a shared model is reached only through the router, so it is always planned, and so
  // is any model the router can take: a local one for its gate, a cloud one so that private chats'
  // requests are cut from it.
  const cloud = isCloudSlot(resolved.slot);
  // Hermes is already sized for this cloud model, so its provider isn't asked again on each send.
  // A size applied for a chain can be a fallback's, so that one doesn't count.
  const applied = getLastAppliedLlm();
  const knownContext =
    cloud && applied?.alone && !resolved.needsRestart ? { tokens: applied.contextLength } : undefined;
  return fallbacks.length ||
    privacyLocked ||
    resolved.slot === 'peer' ||
    resolved.slot === 'confidential' ||
    (routing.gateLocal && resolved.slot === 'local') ||
    (routing.routeCloud && cloud)
    ? planInferenceChain(
        { slot: resolved.slot, modelId: resolved.modelId, ...(resolved.peer ? { peer: resolved.peer } : {}) },
        fallbacks,
        { privacyLocked, ...routing, ...(knownContext ? { knownContext } : {}), ...(projectFloor ? { projectFloor } : {}) }
      )
    : ({ kind: 'direct' } as const);
}

/**
 * The chain a send in this chat would be planned with, for a one-off request about the chat. The
 * request leaves from this computer, so a local model is always behind the model gate and a cloud
 * model alone is asked directly.
 */
export function planSessionChain(sessionId: string, resolved: ResolvedSessionInference) {
  const privacyLocked = sessionPrivacyLocked(sessionId);
  return planResolved(resolved, privacyLocked, sessionPoolFloor(sessionId, privacyLocked), { gateLocal: true });
}

/** What the chat's UI shows: the resolved inference and whether the privacy lock stops a send. */
async function resolveForChat(sessionId: string | null): Promise<ResolvedSessionInference | null> {
  const resolved = await resolveSessionInference(sessionId);
  if (!resolved || !sessionPrivacyLocked(sessionId)) return resolved;
  const projectFloor = sessionPoolFloor(sessionId, true);
  const plan = resolved.configured ? await planResolved(resolved, true, projectFloor) : null;
  const refused = plan?.kind === 'refused' && plan.privacy === true ? plan : null;
  return {
    ...resolved,
    privacyLocked: true,
    privacyRefused: refused !== null,
    ...(projectFloor ? { projectFloor } : {}),
    ...(refused?.poolStop ? { poolStop: refused.poolStop } : {}),
  };
}

/**
 * The first entry that can send a request somewhere a private project's request can't go, when
 * that project's pools reach no lower than `floor`; -1 without one. An entry with no upstream is
 * never sent anything. A pool counts as private only when it was planned for a privacy-locked chat
 * at `floor` or higher: only then does its upstream keep every level below `floor` out. With pools
 * off (`floor` undefined) a pool entry can't serve anyway.
 */
function firstBelow(chain: RouterChain, floor: TrustLevel | undefined): number {
  return chain.entries.findIndex((state) => {
    const upstream = chain.upstreams[state.key];
    if (!upstream) return false;
    if (!state.private) return true;
    if (state.entry.slot !== 'confidential') return false;
    const { pool } = upstream;
    if (pool?.privateProject !== true) return true;
    return Boolean(floor && !(pool.projectFloor && meetsLevel(pool.projectFloor, floor)));
  });
}

/** The higher of two levels. */
function stricter(a: TrustLevel, b: TrustLevel): TrustLevel {
  return meetsLevel(a, b) ? a : b;
}

/**
 * Whether any of the chats is private, and the highest pool floor among those. A chat's floor is
 * the one its running turn was planned at, or its project's now when that is higher (Allow level B
 * undone).
 */
function privateChats(sessionIds: string[]): { any: boolean; floor?: TrustLevel } {
  let any = false;
  let floor: TrustLevel | undefined;
  for (const id of sessionIds) {
    if (!sessionPrivacyLocked(id)) continue;
    any = true;
    for (const level of [poolFloorSent(id), sessionPoolFloor(id, true)]) {
      if (level) floor = floor ? stricter(floor, level) : level;
    }
  }
  return { any, ...(floor ? { floor } : {}) };
}

/**
 * The ids of every running turn's chat, or of those whose requests carry `routerKey`. A turn counts
 * from the moment its chain is registered. A held turn has sent nothing and registered nothing.
 */
function runningChatIds(routerKey?: string): string[] {
  const starting = admittedTurns().filter((turn) => turn.decided);
  const ids = [...listSubmittedTurns(), ...starting].flatMap((turn) => turn.sessionIds);
  return routerKey === undefined ? ids : ids.filter((id) => routerKeyFor(id) === routerKey);
}

/** The chats a send's chain would also serve: turns running on its key, and other chats' late calls. */
function chatsSharingKey(sessionId: string): string[] {
  const key = routerKeyFor(sessionId);
  return [...runningChatIds(key), ...recentChatsFor(key).filter((id) => id !== storedId(sessionId))];
}

/** Whether `chain` can take a request of one of these chats somewhere its private project can't. */
function tooWideFor(chain: RouterChain, sessionIds: string[]): boolean {
  const chats = privateChats(sessionIds);
  return chats.any && firstBelow(chain, chats.floor) >= 0;
}

/**
 * What the router serves a request, cut for the private chats it can come from. A chat's own chain
 * is cut for the chat it was sent for. The default chain answers requests Boundary can't place, so
 * any running turn may have sent one, and so may the chat the key names. Either is cut for every
 * chat still sending under the key: a branch sends its parent's.
 */
function cutForPrivateChats(chain: RouterChain, sessionKey: string | null, sessionId: string | null): RouterChain {
  const { any, floor } = privateChats([
    ...(sessionId ? [sessionId] : [...(sessionKey ? [sessionKey] : []), ...runningChatIds()]),
    ...(sessionKey ? [...runningChatIds(sessionKey), ...recentChatsFor(sessionKey)] : []),
  ]);
  const below = any ? firstBelow(chain, floor) : -1;
  if (below < 0) return chain;
  // As the lock does when it plans: nothing from the first such entry on.
  const kept = chain.entries.slice(0, below).filter(({ key }) => chain.upstreams[key]);
  return { ...chain, upstreams: Object.fromEntries(kept.map(({ key }) => [key, chain.upstreams[key]])) };
}

setRouterChatGuard({ running: (routerKey) => runningChatIds(routerKey).length > 0, cut: cutForPrivateChats });

/** The id Boundary's records outlive a runtime id under. */
function storedId(sessionId: string): string {
  return getStoredSessionAlias(sessionId) ?? sessionId;
}

/**
 * Registers what the router serves the chat's requests, or null when they go to its model without
 * the router, and notes that the chat sent.
 */
function noteSentChain(sessionId: string | undefined, chain: RouterChain | null): void {
  if (!sessionId) return;
  const key = routerKeyFor(sessionId);
  if (chain) setSessionRouterChain(key, chain, storedId(sessionId));
  else clearSessionRouterChain(key);
  noteChatSent(storedId(sessionId), key);
}

/**
 * The chat's session was replaced by one with another id. Hermes sends the new one's, so what a
 * send registered moves there. Called before the new session gets a prompt, so before its first
 * request.
 */
export function moveSentChain(fromId: string, toId: string): void {
  const from = { key: routerKeyFor(fromId), sessionId: storedId(fromId) };
  const to = { key: routerKeyFor(toId), sessionId: storedId(toId) };
  const floor = poolFloorSent(fromId);
  if (floor) notePoolFloorSent(toId, floor);
  if (from.sessionId === to.sessionId) return;
  moveSessionRouterChain(from, to);
  if (!recentChatsFor(from.key).includes(from.sessionId)) return;
  forgetChatSent(from.sessionId);
  noteChatSent(to.sessionId, to.key);
}

export async function getSessionInferenceSnapshot(
  sessionId: string
): Promise<HermesSessionInferenceResult> {
  if (!sessionId.trim()) {
    return {
      success: false,
      override: null,
      resolved: await resolveForChat(null),
      marks: [],
      poolTurns: [],
      turnWindows: [],
      error: 'Missing session.',
    };
  }
  return {
    success: true,
    override: getSessionInference(sessionId),
    resolved: await resolveForChat(sessionId),
    marks: listSessionInferenceMarks(sessionId),
    poolTurns: listPoolServedTurns(sessionId),
    turnWindows: listTurnWindows(sessionId),
  };
}

export async function setSessionInferenceOverride(
  payload: HermesSessionInferenceSetPayload
): Promise<HermesSessionInferenceResult> {
  const sessionId = payload.sessionId?.trim();
  if (!sessionId) {
    return {
      success: false,
      override: null,
      resolved: null,
      marks: [],
      poolTurns: [],
      turnWindows: [],
      error: 'Missing session.',
    };
  }
  // Refusals after the session id is known still report the chat's current inference.
  const refused = async (error: string): Promise<HermesSessionInferenceResult> => ({
    success: false,
    override: getSessionInference(sessionId),
    resolved: await resolveForChat(sessionId),
    marks: listSessionInferenceMarks(sessionId),
    poolTurns: listPoolServedTurns(sessionId),
    turnWindows: listTurnWindows(sessionId),
    error,
  });
  // Only a provider a chat can pick: never infrastructure (ADR 0015 §3), a provider that left the
  // catalog, or a value that isn't a slot id.
  if (!isVisibleChatProvider(payload.provider)) {
    return refused('That provider is not connected.');
  }
  // A chain may keep a cloud fallback, which the lock cuts; a chat can't start on one (ADR 0033 §4).
  if (payload.provider !== 'local' && sessionPrivacyLocked(sessionId)) {
    return refused('This project is private, so its chats can’t use a cloud model.');
  }
  const connection = await getSlotLlmConnection(payload.provider);
  if (!connection) {
    return refused('That provider is not connected.');
  }
  const modelId = payload.modelId.trim() || connection.modelId;
  const prior = getSessionInference(sessionId);
  // What the chat used before, inherited or not: turning on a fallback for the model it already
  // uses is not a switch.
  const before = await resolveSessionInference(sessionId);
  const kept = await keepChainFallbacks(
    { slot: payload.provider, modelId },
    payload.fallbacks ?? prior?.fallbacks ?? []
  );
  if (kept.ok === false) {
    return {
      success: false,
      override: prior,
      resolved: await resolveForChat(sessionId),
      marks: listSessionInferenceMarks(sessionId),
      poolTurns: listPoolServedTurns(sessionId),
      turnWindows: listTurnWindows(sessionId),
      error: kept.error,
    };
  }
  setSessionInference(sessionId, { provider: payload.provider, modelId, fallbacks: kept.fallbacks });
  if (before?.slot !== payload.provider || before.modelId !== modelId) {
    appendSessionInferenceMark(sessionId, {
      kind: 'switched',
      provider: payload.provider,
      modelId,
    });
  }
  return getSessionInferenceSnapshot(sessionId);
}

export async function clearSessionInferenceOverride(
  sessionId: string
): Promise<HermesSessionInferenceResult> {
  const id = sessionId.trim();
  if (!id) {
    return {
      success: false,
      override: null,
      resolved: await resolveForChat(null),
      marks: [],
      poolTurns: [],
      turnWindows: [],
      error: 'Missing session.',
    };
  }
  clearSessionInference(id);
  return getSessionInferenceSnapshot(id);
}

/** Told before an apply (`restarting` false), and again only if Hermes really restarts for it. */
export type InferenceApplyListener = (
  resolved: ResolvedSessionInference,
  sharedUnavailable: boolean,
  restarting: boolean
) => void;

type InferenceReady =
  /** `resolved` is absent when a stack on another computer answers with its own model. */
  | { ok: true; resolved?: ResolvedSessionInference }
  /** The turn has to wait in line and check again. Nothing was applied or registered. */
  | { ok: false; wait: TurnNeed['kind']; model: string }
  | { ok: false; error: string; errorCode?: HermesChatStartErrorCode; sharedUnavailable?: boolean; provider?: string };

function slotAnswerName(slot: InferenceSlotId): string {
  return slot === 'local' ? 'your local model' : inferenceSlotLabel(slot);
}

/** A failed probe only shows the service didn't answer, so the words stop there. */
function unanswered(names: string[], sharedUnavailable: boolean): InferenceReady {
  const who = names.join(' and ');
  return {
    ok: false,
    error: sharedUnavailable
      ? `Your shared model isn’t available and ${who} didn’t answer, so your message wasn’t sent.`
      : `${who.charAt(0).toUpperCase()}${who.slice(1)} didn’t answer, so your message wasn’t sent.`,
    errorCode: 'provider-unreachable',
    ...(sharedUnavailable ? { sharedUnavailable } : {}),
  };
}

async function slotAnswers(slot: InferenceSlotId): Promise<boolean> {
  return (await probeSlotHealth(slot)).health !== 'unreachable';
}

/**
 * The chain's slots when none of them answers and no online member or pool can serve; otherwise
 * null. A pool isn't probed: the router moves between its providers before the first byte.
 */
async function silentChainSlots(entries: InferenceChainEntryState[]): Promise<string[] | null> {
  const usable = entries.filter((state) => !state.stale).map((state) => state.entry.slot);
  if (usable.includes('peer') || usable.includes('confidential')) return null;
  const names: string[] = [];
  for (const slot of new Set(usable as InferenceSlotId[])) {
    if (await slotAnswers(slot)) return null;
    names.push(slotAnswerName(slot));
  }
  return names.length ? names : null;
}

/**
 * The refusal for a chat that can only use the local model, when its server doesn't answer. It is
 * asked on every send, routed or not: the router has nothing to fall back to.
 */
async function localUnanswered(
  fallbacks: InferenceChainEntry[],
  privacyLocked: boolean,
  sharedUnavailable: boolean
): Promise<InferenceReady | null> {
  if ((await probeSlotHealth('local')).health !== 'unreachable') return null;
  return {
    ok: false,
    error: sharedUnavailable
      ? 'Your shared model isn’t available and your local model didn’t answer, so your message wasn’t sent.'
      : privacyLocked
        ? 'Local model unreachable. Retry when it’s back.'
        : `Local model unreachable. Retry, or send this message via ${firstCloudLabel(fallbacks)}.`,
    errorCode: 'local-unreachable',
    ...(sharedUnavailable ? { sharedUnavailable } : {}),
  };
}

/**
 * Every fallback is a slot the lock cuts or one with no connection, read from the store. A local,
 * shared or pool fallback counts as able to serve; planning says whether it can.
 */
async function noFallbackServes(fallbacks: InferenceChainEntry[], privacyLocked: boolean): Promise<boolean> {
  for (const { slot } of fallbacks) {
    if (slot === 'local' || slot === 'peer' || slot === 'confidential') return false;
    if (!privacyLocked && (await getSlotLlmConnection(slot))) return false;
  }
  return true;
}

/**
 * Whether a send must probe though it needs no apply: the rest of the chain has to answer now.
 * With this and an apply as the only triggers, an ordinary send adds no network call. Nothing is
 * cached: a probe is cheap next to an apply, and a Retry has to ask afresh.
 */
function sharedProviderOffline(entries: InferenceChainEntry[]): boolean {
  const peers = entries.flatMap((entry) => (entry.slot === 'peer' && entry.peer ? [entry.peer] : []));
  return peers.length > 0 && peers.some((peer) => !sharedModelFacts().providerOnline(peer));
}

/**
 * Checks what the chat's send goes to, and moves Hermes there when it has to. `turn` counts as
 * running from here, so nothing is applied under it between this check and its end. Its chain is
 * registered only in the step that lets it go ahead: a turn told to wait has left nothing behind.
 * The caller ends `turn` after a refusal.
 */
export async function ensureResolvedInferenceReady(
  sessionId: string | undefined,
  onApply: InferenceApplyListener | undefined,
  turn: TurnPlace
): Promise<InferenceReady> {
  const planned: { floor?: TrustLevel } = {};
  const ready = await resolvedInferenceReady(sessionId, onApply, planned, turn);
  // Only a send that goes ahead sets the floor its turn runs at; a refused one sends nothing.
  if (ready.ok && sessionId && planned.floor) notePoolFloorSent(sessionId, planned.floor);
  return ready;
}

/** `planned.floor` is set to the pool floor the chain was planned at, for a private chat. */
async function resolvedInferenceReady(
  sessionId: string | undefined,
  onApply: InferenceApplyListener | undefined,
  planned: { floor?: TrustLevel },
  turn: TurnPlace
): Promise<InferenceReady> {
  // An apply may be restarting Hermes or moving it to a model that's about to be cancelled, so
  // this waits and then decides from what is true by then.
  const before = await resolveSessionInference(sessionId);
  const onRestart = () => {
    if (before) onApply?.(before, false, true);
  };
  for (;;) {
    await settleHermesApply(onRestart);
    if (turn.enter()) break;
    await turn.applyEnded(onRestart);
  }
  const resolved = await resolveSessionInference(sessionId);
  if (!resolved?.configured) {
    // Boundary has applied no model to a stack on another computer, so it answers with the model
    // its own .env names (ensureAssistantStackAndApplyLlm skips the apply). If it has none,
    // Hermes says so in the reply.
    if (isRemoteStackLocation()) return turn.claim({ kind: 'none' }) ? { ok: true } : { ok: false, wait: 'none', model: '' };
    return {
      ok: false,
      error: 'No model is chosen, so your message wasn’t sent. Choose one in Inference.',
    };
  }
  const shared = resolved.slot === 'peer';
  const pool = resolved.slot === 'confidential';
  // llm-proxy goes through the router only on a managed stack, and a shared model or pool needs it.
  if ((shared || pool) && isLocalAssistantStackMode()) {
    return {
      ok: false,
      error: `${shared ? 'Shared models' : 'Confidential pools'} can’t serve in local-stack mode. Pick another model in Inference.`,
      errorCode: 'apply-failed',
    };
  }
  const fallbacks = resolved.fallbacks ?? [];
  const privacyLocked = sessionPrivacyLocked(sessionId);
  const projectFloor = sessionPoolFloor(sessionId, privacyLocked);
  if (projectFloor) planned.floor = projectFloor;
  // A chain that still lists a shared model is down to the local or a direct model only because
  // that one can't serve.
  const sharedUnavailable = !privacyLocked && fallbacks.some((entry) => entry.slot === 'peer');
  // Planning asks the local server for its context, so a server that hangs is probed meanwhile
  // rather than after. Only where nothing else can serve: other sends add no probe.
  const probeLocal = () => localUnanswered(fallbacks, privacyLocked, sharedUnavailable);
  // Never rejects. Asked for now, and awaited only by a send that isn't refused.
  const limits = localTurnServer(resolved);
  const onlyLocal = resolved.slot === 'local' && (await noFallbackServes(fallbacks, privacyLocked));
  const [plan, localRefusal] = await Promise.all([
    planResolved(resolved, privacyLocked, projectFloor),
    onlyLocal ? probeLocal() : null,
  ]);
  if (plan.kind === 'refused') {
    if (plan.privacy) return { ok: false, error: plan.error, errorCode: 'private-refused' };
    return {
      ok: false,
      error: plan.error,
      ...(shared ? { errorCode: 'apply-failed' as const, provider: resolved.peer?.providerId } : {}),
      ...(pool ? { errorCode: 'apply-failed' as const } : {}),
    };
  }
  if (plan.kind === 'routed') {
    if (plan.offline) {
      return { ok: false, error: plan.offline, errorCode: 'apply-failed', provider: resolved.peer?.providerId };
    }
    const llm =
      resolved.slot === 'peer'
        ? sharedModelConnection(resolved.modelId)
        : resolved.slot === 'confidential'
          ? poolConnection(resolved.modelId)
          : await getSlotLlmConnection(resolved.slot);
    if (!llm) {
      return { ok: false, error: 'That provider is not connected.', errorCode: 'apply-failed' };
    }
    const loneLocal = resolved.slot === 'local' && isLoneLocal(plan.chain.entries);
    const lone = loneLocal || isLoneCloud(plan.chain.entries);
    const last = getLastAppliedLlm();
    const current = llmFingerprintsMatch(last, {
      slot: resolved.slot,
      endpointUrl: llm.endpointUrl,
      modelId: resolved.modelId,
      routed: true,
      // A lone model's server doesn't always say its context, such as while a local model is
      // unloaded. That isn't a new size for Hermes.
      contextLength: plan.chain.contextLength ?? (loneLocal || (lone && last?.alone) ? last?.contextLength : undefined),
    });
    // A slower fallback was added: Hermes would drop its replies on the timeout it has now.
    const timeoutTooShort =
      last?.staleTimeoutS !== undefined && hermesStaleTimeoutFor(plan.slowestUrl) > last.staleTimeoutS;
    const needsApply = !(current && inferenceRouterPushed()) || timeoutTooShort;
    if (loneLocal) {
      const refusal = onlyLocal ? localRefusal : await probeLocal();
      if (refusal) return refusal;
    } else if (needsApply || sharedProviderOffline(plan.chain.entries.map((state) => state.entry))) {
      // The router falls back on its own, so this stops only when nothing in the chain answers.
      const silent = await silentChainSlots(plan.chain.entries);
      if (silent) {
        return unanswered(silent, plan.chain.entries.some((state) => state.entry.slot === 'peer' && state.stale));
      }
    }
    const goesTo = startNeed(await limits);
    // No await from here to the chain's registration, or to the apply: another turn's claim in
    // between could change what these answer.
    const { chain } = plan;
    const before = () => (sessionId ? turnsBeforeChain(sessionId, chain, turn) : []);
    if (before().length > 0) {
      turn.claim({ kind: 'chat', model: resolved.modelId, turns: before });
      return { ok: false, wait: 'chat', model: resolved.modelId };
    }
    // Another chat with this key, a branch or its parent, would get this chain for the calls Hermes
    // makes after its turn. So would this chat's own running turn.
    if (sessionId && tooWideFor(plan.chain, chatsSharingKey(sessionId))) {
      return {
        ok: false,
        error:
          'This chat shares its history with a private project’s chat that replied in the last few ' +
          'minutes, and it can use a model that isn’t private. Try again in a few minutes.',
      };
    }
    if (!needsApply) {
      if (!turn.claim(goesTo)) return { ok: false, wait: goesTo.kind, model: resolved.modelId };
      // Same model and context for Hermes: only the router's chains change (ADR 0033 §9). The
      // default stays as it is while a private turn runs that this chain is too wide for.
      if (!tooWideFor(plan.chain, runningChatIds())) setInferenceRouterChain(plan.chain);
      noteSentChain(sessionId, plan.chain);
      return { ok: true, resolved };
    }
    const applied = await applyResolved(
      turn,
      resolved,
      { ...llm, modelId: resolved.modelId, slot: resolved.slot, plan },
      (restarting) => onApply?.(resolved, lone && sharedUnavailable, restarting)
    );
    if (applied.ok === false) return applied;
    // Free after its own apply, unless Settings began one meanwhile.
    if (!turn.claim(goesTo)) return { ok: false, wait: goesTo.kind, model: resolved.modelId };
    noteSentChain(sessionId, plan.chain);
    return applied;
  }
  // A shared model or pool is always routed, so what's left here is a slot's direct connection.
  if (resolved.slot === 'peer' || resolved.slot === 'confidential') {
    return {
      ok: false,
      error: resolved.slot === 'peer' ? 'That shared model has no route.' : 'That confidential pool has no route.',
      errorCode: 'apply-failed',
    };
  }
  if (resolved.slot === 'local') {
    const refusal = onlyLocal ? localRefusal : await probeLocal();
    if (refusal) return refusal;
  }
  // Leaving a chain points llm-proxy back at the provider, which needs an apply.
  const needsApply = resolved.needsRestart || getLastAppliedLlm()?.routed === true;
  if (
    resolved.slot !== 'local' &&
    (needsApply || (sharedUnavailable && sharedProviderOffline(fallbacks))) &&
    !(await slotAnswers(resolved.slot))
  ) {
    return unanswered([slotAnswerName(resolved.slot)], sharedUnavailable);
  }
  if (needsApply) {
    const llm = await getSlotLlmConnection(resolved.slot);
    if (!llm) {
      return {
        ok: false,
        error: 'That provider is not connected.',
        errorCode: 'apply-failed',
      };
    }
    const applied = await applyResolved(
      turn,
      resolved,
      { ...llm, modelId: resolved.modelId, slot: resolved.slot },
      (restarting) => onApply?.(resolved, sharedUnavailable, restarting)
    );
    if (applied.ok === false) return applied;
  }
  const goesTo = startNeed(await limits);
  if (!turn.claim(goesTo)) return { ok: false, wait: goesTo.kind, model: resolved.modelId };
  noteSentChain(sessionId, null);
  return { ok: true, resolved };
}

/** What a turn needs once Hermes is on its model. */
function startNeed(server: RepliesAtOnce | null): TurnNeed {
  return server ? { kind: 'server', server: server.server, limit: server.limit } : { kind: 'none' };
}

/** Applies the turn's model, or has the turn wait until no other runs. */
async function applyResolved(
  turn: TurnPlace,
  resolved: ResolvedSessionInference,
  connection: NonNullable<Parameters<typeof applyLlmConnectionToHermes>[0]>,
  onStep?: (restarting: boolean) => void
): Promise<InferenceReady> {
  // Applying can restart Hermes (and in managed mode switches the proxy's one upstream), which
  // would cut off any reply still running.
  if (!turn.claim({ kind: 'switch', model: resolved.modelId })) {
    return { ok: false, wait: 'switch', model: resolved.modelId };
  }
  onStep?.(false);
  const applied = await applyLlmConnectionToHermes(connection, {
    onRestart: () => {
      onStep?.(true);
      turn.restarting();
    },
  });
  if (!applied.success) {
    return {
      ok: false,
      error: applied.error ?? 'Could not apply the inference connection.',
      errorCode: 'apply-failed',
    };
  }
  return { ok: true, resolved };
}

/** This app run, so a window a previous run left open can be told from a turn still running. */
const THIS_RUN = randomUUID();

/**
 * The chat's turn windows, oldest first. A window an earlier run left open (the app quit
 * mid-turn, while Hermes may have kept running it) ends where the next window that ran ends, or
 * never when there is none, so a reply of either turn sits in two windows and gets no line. A
 * window that ended at its own start (a send that never ran) is skipped, since it held nothing.
 */
function listTurnWindows(sessionId: string): TurnWindow[] {
  const stored = listSessionTurnWindows(sessionId).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const windows: TurnWindow[] = stored.map((w) => ({ startedAt: w.startedAt, endedAt: w.endedAt }));
  const ran = (w: StoredTurnWindow): boolean => w.endedAt === null || w.endedAt > w.startedAt;
  for (let i = stored.length - 1; i >= 0; i -= 1) {
    if (stored[i].endedAt === null && stored[i].run !== THIS_RUN) {
      let next = i + 1;
      while (next < stored.length && !ran(stored[next])) next += 1;
      windows[i].endedAt = windows[next]?.endedAt ?? null;
    }
  }
  return windows;
}

/**
 * Opens the chat's window for a send that reached main, before its gate, so a reply is matched to
 * a turn only while that turn alone was running, whatever answers it, or if nothing does. Only
 * pool replies read windows, so nothing is written while pools are off.
 */
export function noteTurnStarted(sessionId: string, at: number): void {
  if (!chainPoolsEnabled()) return;
  appendSessionTurnWindow(sessionId, { startedAt: new Date(at).toISOString(), endedAt: null, run: THIS_RUN });
}

/**
 * Ends the window opened at `startedAt`, under the first of `sessionIds` that holds it: a resume
 * during the turn can move the chat's windows to a new id. Nothing while pools are off.
 */
export function noteTurnEnded(sessionIds: readonly string[], startedAt: number, endedAt: number): void {
  if (!chainPoolsEnabled()) return;
  const started = new Date(startedAt).toISOString();
  const ended = new Date(Math.max(endedAt, startedAt)).toISOString();
  for (const id of new Set(sessionIds)) {
    if (closeSessionTurnWindow(id, started, ended)) return;
  }
}

/**
 * The key this chat's requests carry to the router: the stored id of the chat it was first branched
 * from, or its own. Hermes sends the root of the session's lineage (`agent/opencode_affinity.py`),
 * while a turn runs under the gateway's runtime id; the alias table ties the two.
 */
export function routerKeyFor(sessionId: string): string {
  const seen = new Set<string>();
  let id = sessionId;
  for (;;) {
    const stored = getStoredSessionAlias(id) ?? id;
    seen.add(stored);
    const parent = (getSessionBranch(stored) ?? getSessionBranch(id))?.parentId;
    if (!parent || seen.has(getStoredSessionAlias(parent) ?? parent)) return stored;
    id = parent;
  }
}

/**
 * Request ids of the turns this one waits for before its chat's key gets `chain`. The router has
 * one chain for a key, and a branch, its parent and a chat's own sends share one. Registering
 * `chain` would change where the next requests of a turn running on another go. A turn already
 * waiting for the key goes first, or a parent that keeps sending would hold its branch for good.
 */
function turnsBeforeChain(sessionId: string, chain: RouterChain, turn: TurnPlace): string[] {
  const key = routerKeyFor(sessionId);
  const registered = sessionRouterChain(key);
  const running = registered && !sameRouterChain(registered, chain) ? admittedTurns().filter((t) => t.decided) : [];
  return [...running, ...turn.aheadForChain()]
    .filter((other) => other.sessionIds.some((id) => routerKeyFor(id) === key))
    .map((other) => other.requestId);
}

/**
 * The router's answer for this turn, from the chat's own key and only for a request sent since the
 * turn began. Hermes titles a chat and reviews its memory after a turn with the chat's session
 * key, and those requests can go to another entry. Another chat's answer is never used.
 */
function servedThisTurn(sessionId: string, turnStartedAt: number): RouterServed | null {
  const served = latestInferenceRouterServed(routerKeyFor(sessionId));
  return served && served.requestedAt >= turnStartedAt ? served : null;
}

/**
 * After a turn a pool answered: which provider, its catalog name and level (spec decision 9),
 * and the turn's move: the last any of its requests made, since later ones stay and report none.
 * Recorded only from an answer carrying this chat's session key, and only when Boundary's
 * provider list names the provider, so a reply's line can be missing but never wrong.
 */
function notePoolServed(
  sessionId: string,
  served: RouterServed | null,
  turnStartedAt: number,
  poolTurn: RouterPoolTurn,
  windowStartedAt: number | null
): void {
  if (!served?.pool) return;
  const label = poolProviderLabel(served.pool.providerId);
  if (!label) return;
  appendPoolServedTurn(sessionId, {
    at: new Date(turnStartedAt).toISOString(),
    windowStartedAt: windowStartedAt == null ? null : new Date(windowStartedAt).toISOString(),
    modelId: served.modelId,
    providerId: served.pool.providerId,
    providerName: label.name,
    level: label.level,
    ...(label.levelCapReason ? { levelCapReason: label.levelCapReason } : {}),
    moved: poolTurn.moved ?? served.pool.moved,
    mixedProviders: poolTurn.mixedProviders,
  });
}

/**
 * After a turn: when a fallback answered its last request, mark the chat so the transcript says
 * which provider answers from that reply on (ADR 0033 §3), and mark it again when the primary next
 * answers, so the chip knows the fallback is over. Only the router's record for the chat's session
 * counts. A run of turns on the same fallback is marked once. A turn that could only have gone to
 * one model, on a chain cut to it, went to the primary if it replied at all. A turn a pool
 * answered also records its provider.
 */
export function noteFallbackServed(
  sessionId: string,
  turnStartedAt: number,
  replied = false,
  /** The turn's window (`noteTurnStarted`), which its pool record names. */
  windowStartedAt: number | null = null
): void {
  const last = listSessionInferenceMarks(sessionId).at(-1);
  const latest = servedThisTurn(sessionId, turnStartedAt);
  const poolTurn = takeInferenceRouterPoolTurn(routerKeyFor(sessionId), turnStartedAt);
  notePoolServed(sessionId, latest, turnStartedAt, poolTurn, windowStartedAt);
  const applied = soleAppliedModel(routerKeyFor(sessionId));
  const served: Pick<RouterServed, 'slot' | 'modelId' | 'peer' | 'fellBack'> | null = latest
    ? latest
    : replied && applied
      ? { slot: applied.slot, modelId: applied.modelId, fellBack: false }
      : null;
  if (!served || (!served.fellBack && last?.kind !== 'fell-back')) return;
  const provider = served.slot === 'peer' ? served.slot : isVisibleChatProvider(served.slot) ? served.slot : null;
  if (!provider) return;
  if (served.fellBack && last?.kind === 'fell-back' && last.provider === provider && last.modelId === served.modelId) {
    return;
  }
  const sharedBy = served.peer ? sharedProviderNames(served.peer) : null;
  // Dated from the turn's start, so the mark sits above the reply it begins with.
  appendSessionInferenceMark(
    sessionId,
    {
      kind: served.fellBack ? 'fell-back' : 'recovered',
      provider,
      modelId: served.modelId,
      ...(sharedBy ? { sharedBy } : {}),
    },
    new Date(turnStartedAt)
  );
}

type TurnServed = Pick<RouterServed, 'slot' | 'modelId' | 'peer' | 'pool' | 'fellBack'>;

/**
 * Where a turn's words went, judged when the turn ends (ADR 0081 §3), or null when Boundary can't
 * say: a pool provider its list doesn't name. A local model is on this Mac when its stored endpoint
 * is on loopback, as the composer line judges it.
 */
async function wordsServed(served: TurnServed): Promise<WordsServed | null> {
  let route: ModelRoute;
  if (served.slot === 'local') {
    const connection = await getSlotLlmConnection('local');
    route = { kind: 'local', machine: isLoopbackUrl(connection?.endpointUrl) ? 'this-mac' : 'other-machine' };
  } else if (served.slot === 'peer') {
    route = { kind: 'peer', member: (served.peer && sharedProviderNames(served.peer)?.person) || 'A member' };
  } else if (served.slot === 'confidential') {
    const label = served.pool ? poolProviderLabel(served.pool.providerId) : null;
    if (!label) return null;
    route = { kind: 'pool', provider: label, floor: label.level };
  } else {
    route = { kind: 'cloud', name: inferenceSlotLabel(served.slot) };
  }
  const verdict = modelRouteZone(route, THIS_HOST);
  return { destination: verdict.destination, zone: verdict.zone, fellBack: served.fellBack };
}

/**
 * After a turn: adds the provider that answered it to what left the chat (boundary zones decision
 * 10) when it is at the edge or outside. Only the router's record for this chat's own session key
 * counts, never another chat's latest answer. Without one, a turn that could only have gone to
 * the applied model did, replied or not: the prompt was sent. True when something was added.
 */
export async function noteWordsCrossing(sessionId: string, turnStartedAt: number): Promise<boolean> {
  const applied = soleAppliedModel(routerKeyFor(sessionId));
  const served: TurnServed | null =
    servedThisTurn(sessionId, turnStartedAt) ??
    (applied ? { slot: applied.slot, modelId: applied.modelId, fellBack: false } : null);
  if (!served) return false;
  const words = await wordsServed(served);
  if (!words || words.zone === 'inside') return false;
  recordSessionWordsCrossing(sessionId, words, new Date(turnStartedAt));
  return true;
}
