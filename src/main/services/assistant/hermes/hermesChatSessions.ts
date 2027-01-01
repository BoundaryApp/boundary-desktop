import { deleteStepPlans, moveStepPlans } from './stepPlanStore';
import { noteTurnGated } from './hermesTurnWaiter';
import { allowBoundaryBrowserRelaunch } from '../../hostBridge/hostBridgeService';
import { getHostCallAttribution, getHostChanges } from '../../hostBridge/hostChangeServices';
import { writeFileAttributionCommand } from '../../hostBridge/hostCallAttribution';
import { hostRunArgsOf } from '../../../../shared/hostRunLabel';
import { createHash, randomUUID } from 'node:crypto';
import type {
  HermesChatBreakdownResult,
  HermesChatToolsResult,
  HermesChatCancelPayload,
  HermesChatCreateThreadResult,
  HermesChatBranchInfo,
  HermesChatBranchPayload,
  HermesChatBranchResult,
  HermesChatHistoryResult,
  HermesChatListThreadsResult,
  HermesChatMessage,
  HermesChatPhaseEvent,
  HermesChatRewindRequest,
  HermesChatStartPayload,
  HermesChatStartResult,
  HermesChatThreadSummary,
  HermesChatStartErrorCode,
  HermesChatToolEvent,
  HermesChatTurnStats,
  HermesConversationKind,
  HermesCreateHermesChatPayload,
  HermesOpenAgentDmPayload,
  HermesOpenAgentDmResult,
  HermesChatUsageSnapshot,
  HermesNoReply,
} from '../../../../shared/types/hermesChat';
import { TOOLS_OFF_TURN_CONTEXT } from '../../../../shared/toolsSwitch';
import { type AgentProfile, BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import type { MessageCompletePayload } from './vendor/gateway-contract.generated';
import { JsonRpcGatewayError } from './vendor/json-rpc-channel';
import type { IpcResult } from '../../../../shared/ipc/result';
import { getHermesGatewaySession } from './hermesGatewaySession';
import { listAgentChats, listAgentConversations, resetAgentSessionsForTests } from './hermesAgentSessions';
import { isWritingVoiceCalibrationSession } from '../writingVoices/writingVoiceStore';
import {
  resolveSessionWritingVoice,
  setChatWritingVoice,
  writingVoiceRoomPart,
  writingVoiceTurnContext,
} from '../writingVoices/agentWritingVoices';
import { mapUsageSnapshot } from './hermesUsageMap';
import { ensureHermesWebuiSyncToInsights } from './hermesWebuiSync';
import {
  abortTurn,
  type ChatTurn,
  agentHeld,
  beginRunningTurn,
  noteTurnGateWait,
  noteTurnHeld,
  endRunningTurn,
  markEnded,
  openTurn,
  resetRunningTurnsForTests,
  whenChatIdle,
} from './hermesRunningTurns';
import {
  checkInTurn,
  joinTurnLine,
  runHeldTurnNow,
  setHeldTurnQuitWithdraw,
  type TurnPlace,
} from './workloadScheduler';
import { sessionPrivacyLocked } from './resolveSessionInference';
import { hermesReplacements } from '../hermesLifecycle';
import { CodingTurnProgress } from '../coding/codingTurnProgress';
import { CodingTurnStop, endLateCodingEvents } from '../coding/codingTurnStop';
import { OpenToolCalls, onToolComplete, toolPayload } from './hermesToolReactions';
import {
  applyConversationFolder,
  conversationProjectId,
  fileThreads,
  setConversationProjectId,
} from './hermesChatProjects';
import { getActiveHermesProjectId, getStoredHermesProject } from './hermesProjectStore';
import type { AgentThreadScope } from '../../../../shared/agentThreads';
import {
  getWebuiSessionHistory,
  listWebuiSessions,
  mergeHermesThreadLists,
  webuiOnlySessionIds,
} from './hermesWebuiSessions';
import { annotateThreadsWithAgents, readAgentSoul, resolveProfileForAgent } from './hermesAgents';
import {
  agentThreadOf,
  chatIdsFor,
  conversationKindFor,
  distinctIds,
  DM_HISTORY_BUDGET,
  historyBudgetFor,
  screenIdsFor,
  storedIdFor,
} from './hermesSessionIds';
import {
  appendChannelPost,
  recordSessionToolCrossings,
  appendSessionSpeaker,
  consumeUnconsumedPosted,
  listChannelPosts,
  getSessionAgentSlug,
  getSessionLastSentAt,
  getFailedTurnWritingVoice,
  getPromptWritingVoice,
  getSessionWritingVoice,
  moveSessionWritingVoice,
  getSessionSpeakers,
  getStoredAgent,
  listStoredAgents,
  listStoredChannels,
  moveSessionRecords,
  getSessionProjectId,
  copySessionInference,
  getSessionInference,
  sessionIdsOf,
  getSessionBranch,
  setSessionBranch,
  setChannelPostAssistantCount,
  setSessionAgentSlug,
  setSessionLastSentAt,
  setSessionChannelId,
  getAgentThreadId,
  setAgentThreadId,
  getOrchestratorRecord,
  getRoomSoulSent,
  setRoomSoulSent,
  setRoomVoiceSent,
  upsertStoredChannel,
  addFailedTurn,
  agentDeleted,
  deleteFailedChat,
  getFailedChat,
  listFailedChats,
  replaceFailedTurn,
  setNoReply,
  dropHeldSend,
  getHeldSend,
  type HeldSend,
  keepHeldSend,
  markSubmitting,
} from './hermesAgentStore';
import {
  adoptHeldForRetry,
  discardHeldSendsOfChat,
  hasHeldSend,
  holdSendsForQuit,
  keepHeldUnsent,
  setHeldSendRunner,
  stopStoredSend,
  storeHeldSend,
  withHeldChats,
  withHeldSends,
} from './heldSends';
import { setInferenceRouterGateListener } from '../../inference/inferenceRouterService';
import {
  buildChannelHeader,
  buildChannelWakePrompt,
  buildMemberSoulContext,
  buildOrchestratorRoomNote,
  channelForSession,
  mergeChannelTranscript,
  moveChannelSession,
  reconcileChannelSessions,
} from './hermesChannels';
import { parseMemberMentions } from '../../../../shared/hermesMentions';
import { mentionableChannelMembers } from './hermesProjectAgents';
import { inferenceSlotLabel } from '../../../../shared/inferenceDisplay';
import { laterDate, newestFirst } from '../../../../shared/utils/sort';
import {
  ensureResolvedInferenceReady,
  type InferenceApplyListener,
  moveSentChain,
  noteFallbackServed,
  noteTurnEnded,
  noteWordsCrossing,
  noteTurnStarted,
  routerKeyFor,
  setSessionInferenceOverride,
} from './sessionInference';
import { soleAppliedModel } from '../../inference/localGate';
import { lagLog } from '../../../perf/lagLog';
import { sendEvent as send, type EventContents } from '../../../ipc';
import { everyWindow } from '../../windows';
import { roundTenth } from '../../../../shared/lagProbe';
import { broadcastInferenceNoted, broadcastSessionsChanged, onHermesSessionsChanged } from './hermesSessionsChanged';
import {
  describeRewindError,
  planRewind,
  REWIND_UNSUPPORTED_MESSAGE,
  type RewindPlan,
} from './hermesRewind';
import {
  CONTINUE_PROMPT,
  recordNoReply,
  recordReplyWritingVoice,
  recordRoomReplyWritingVoices,
  sessionSettled,
  settleInterruptedTurn,
  withFailedTurns,
  withReplyEndings,
} from './hermesReplyEndings';
import { getLastAppliedLlm } from '../AssistantStackStore';
import { parseRecoveryNotice } from './hermesRecoveryNotice';
import { createStreamCadence } from './streamCadence';
import { TURN_QUIET_MS } from './turnQuiet';
import { persistDebugLog } from '../../../persistDebugLog';
import { CLIENT_CONTEXT_MAX_CHARS } from '../../../../shared/assistantStackConstants';
import { logPostWithoutTurn, logTurnGate, startTurnLog, turnOutcome, type TurnLogFields } from './hermesTurnLog';
import { errorName, errorText } from '../../../../shared/utils/errorText';
import type { TurnToolCall } from '../../../../shared/boundaryCrossings';

const CONTINUE_UNSUPPORTED_MESSAGE =
  'Continue needs the local assistant stack, and is not available in channels.';
const localThreads = new Map<string, HermesChatThreadSummary>();
/** An agent's DM before its first send: a local id with no Hermes session yet (openAgentDm). */
const dmPlaceholderIds = new Set<string>();
/** Session ids that exist only in WebUI JSON (not in gateway state.db). */
const webuiOnlyThreadIds = new Set<string>();
/**
 * Chats made here that Hermes doesn't list yet: session.list leaves out a session with no
 * messages. Without this a new, empty chat drops out of the list on the next refresh, and
 * its composer chip can't file it (ADR 0024 §5). Dropped once Hermes lists the chat.
 */
const unlistedNewChats = new Map<string, HermesChatThreadSummary>();

/** The chat was deleted or moved to another session, so its old stored id must not stay listed. */
export function dropUnlistedChat(sessionId: string): void {
  unlistedNewChats.delete(sessionId);
  unlistedNewChats.delete(storedIdFor(sessionId));
}

function withUnlistedNewChats(
  sessions: HermesChatThreadSummary[],
  storedIdOf: (id: string) => string
): HermesChatThreadSummary[] {
  const listed = new Set(sessions.map((s) => storedIdOf(s.id)));
  const extra: HermesChatThreadSummary[] = [];
  for (const [id, thread] of unlistedNewChats) {
    if (listed.has(storedIdOf(id))) unlistedNewChats.delete(id);
    else extra.push(thread);
  }
  return [...extra, ...sessions];
}

/**
 * Boundary's channels that Hermes doesn't list: it stores no session until the first prompt, so a
 * channel nobody has been woken in would be missing from search and All chats. Annotating and
 * filing give the rows their name and project, as they do for a listed channel's.
 */
function withUnlistedChannels(
  sessions: HermesChatThreadSummary[],
  storedIdOf: (id: string) => string
): HermesChatThreadSummary[] {
  const listed = new Set(sessions.map((s) => storedIdOf(s.id)));
  const extra = listStoredChannels()
    .filter((channel) => !listed.has(storedIdOf(channel.sessionId)))
    .map((channel): HermesChatThreadSummary => ({
      id: channel.sessionId,
      title: `#${channel.slug}`,
      createdAt: channel.createdAt,
      updatedAt: channel.updatedAt,
      source: 'boundary',
      kind: 'channel',
      channelId: channel.id,
      channelSlug: channel.slug,
      agentSlug: BUILTIN_ASSISTANT_SLUG,
    }));
  return [...extra, ...sessions];
}

/**
 * Chats that exist only as Boundary's record of a failed send. A chat Hermes also lists keeps
 * its row, with the record's title if Hermes hasn't given it one.
 */
function withFailedChats(
  sessions: HermesChatThreadSummary[],
  storedIdOf: (id: string) => string
): HermesChatThreadSummary[] {
  const failed = listFailedChats();
  const listed = new Set(sessions.map((s) => storedIdOf(s.id)));
  const extra = Object.entries(failed)
    .filter(([id]) => !listed.has(storedIdOf(id)))
    .map(([id, chat]): HermesChatThreadSummary => ({
      id,
      title: chat.title,
      createdAt: chat.turns[0]?.at,
      updatedAt: chat.turns.at(-1)?.at,
      source: 'boundary',
      agentSlug: chat.agentSlug,
      failed: true,
    }));
  const titled = sessions.map((s) => {
    const title = s.title === 'New chat' ? failed[storedIdOf(s.id)]?.title : undefined;
    return title ? { ...s, title } : s;
  });
  return [...extra, ...titled];
}

function titleFromMessages(messages: HermesChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user')?.content?.trim();
  if (!firstUser) return 'New chat';
  return firstUser.length > 48 ? `${firstUser.slice(0, 48)}…` : firstUser;
}

function rememberThread(thread: HermesChatThreadSummary): void {
  localThreads.set(thread.id, thread);
}

function sendPhase(sender: EventContents, event: HermesChatPhaseEvent): void {
  send(sender, 'hermes-chat:phase', event);
}

function sendTool(sender: EventContents, event: HermesChatToolEvent): void {
  send(sender, 'hermes-chat:tool', event);
}

function sendTurnStats(sender: EventContents, event: HermesChatTurnStats): void {
  send(sender, 'hermes-chat:turn-stats', event);
}

async function gateResolvedInference(
  sender: EventContents,
  requestId: string,
  sessionId: string | undefined,
  place: TurnPlace
): Promise<{ answer: 'ready' | 'wait' | HermesChatStartResult; restarted: boolean }> {
  const gateStartedAt = Date.now();
  let restarted = false;
  let sharedWasUnavailable = false;
  const onApply: InferenceApplyListener = (resolved, sharedUnavailable, restarting) => {
    restarted ||= restarting;
    sharedWasUnavailable = sharedUnavailable;
    // Most applies don't restart Hermes and take moments, so they say nothing of their own.
    if (!restarting && !sharedUnavailable) return;
    sendPhase(sender, {
      requestId,
      sessionId,
      phase: restarting ? 'restarting' : 'preparing',
      toolName: resolved.slot === 'peer' ? resolved.providerDisplayName : inferenceSlotLabel(resolved.slot),
      ...(sharedUnavailable ? { sharedUnavailable } : {}),
    });
  };
  const ready = await ensureResolvedInferenceReady(sessionId, onApply, place);
  const waits = 'wait' in ready;
  logTurnGate({
    requestId,
    sessionId,
    ms: Date.now() - gateStartedAt,
    restarted,
    sharedUnavailable: sharedWasUnavailable,
    blocked: !ready.ok && !waits,
  });
  if (ready.ok === true) return { answer: 'ready', restarted };
  if ('wait' in ready) return { answer: 'wait', restarted };
  if (ready.errorCode) noteTurnGated({ sessionId, errorCode: ready.errorCode });
  return {
    restarted,
    answer: {
      success: false,
      requestId,
      sessionId,
      error: ready.error,
      errorCode: ready.errorCode,
      ...(ready.sharedUnavailable ? { sharedUnavailable: true } : {}),
      ...(ready.provider ? { provider: ready.provider } : {}),
    },
  };
}

/** **Run now** on a held turn: it starts over its server's limit. Refused for any other wait. */
export function runHermesHeldTurnNow(payload: { requestId: string }): IpcResult {
  return { success: runHeldTurnNow(payload.requestId) };
}

/**
 * Quitting with held turns: each leaves the line before the stack stops, and its message stays
 * stored for the next launch (`heldSends.ts`). A waiting calibration has none.
 */
export async function withdrawHeldTurnsForQuit(): Promise<number> {
  return holdSendsForQuit();
}
setHeldTurnQuitWithdraw(withdrawHeldTurnsForQuit);

/** Hermes events the turn log tracks. Their payloads are never logged. */
const TURN_LOGGED_EVENTS = [
  'message.delta',
  'message.complete',
  'session.usage',
  'status.update',
  'turn.heartbeat',
  'tool.start',
  'tool.complete',
  'error',
];

/** Missed `turn.heartbeat` intervals before Boundary asks, on a gateway that sends them. */
const TURN_QUIET_HEARTBEATS = 2.5;
/** Unanswered status checks in a row before a quiet turn is given up on. */
const TURN_QUIET_CHECK_FAILURES = 2;

/** `prompt.submit` with `context` while a turn runs (stack v0.3.3 client-context overlay). */
const CONTEXT_TURN_RUNNING = 4082;
/** The stack refused client context as invalid (CR 0010 R1). */
const CONTEXT_INVALID = 4080;
/** `prompt.submit` on a cron session (stack v0.3.19 overlay `cron_gated_sessions.py`, CR 0033 R2). */
const CRON_READ_ONLY = 4087;

export const CRON_READ_ONLY_ERROR =
  'A scheduled job wrote this chat, so it can’t take replies. Start a new chat to follow up.';

/**
 * Hermes refused a typed turn because the session is a cron job's. Matched on the code, or on
 * the `error_surface` code Hermes's own refusal carries, so a renumbered overlay still matches.
 */
export function isCronReadOnlyError(err: unknown): boolean {
  if ((err as { code?: unknown })?.code === CRON_READ_ONLY) return true;
  const data = (err as { data?: unknown })?.data;
  const surface = data && typeof data === 'object' ? (data as { error_surface?: unknown }).error_surface : null;
  return Boolean(surface) && (surface as { code?: unknown }).code === 'cron_session_read_only';
}

/**
 * Feeds a `host_run` or `write_file` tool.start to the change ledger's attribution (Hermes sends
 * no chat id with the bridge call; CR 0054 R2). Keys: the stored session id and the turn's request id.
 */
function noteHostCallStart(storedId: string, turnKey: string, name: string, args: Record<string, unknown> | undefined): void {
  const run = hostRunArgsOf(name, args);
  if (run) {
    getHostCallAttribution().noteStart(storedId, turnKey, run, Date.now());
  } else if (name === 'mcp__boundary__write_file' && typeof args?.suggested_name === 'string') {
    getHostCallAttribution().noteStart(storedId, turnKey, { command: writeFileAttributionCommand(args.suggested_name) }, Date.now());
  }
}

/** What an Undo put back, told to the agent once: kept until the prompt carrying it is accepted. */
function peekHostRestoredNote(storedId: string): string | null {
  return getHostChanges().peekRestoredNote(storedId);
}

/** Turn context parts joined with a blank line, in order, skipping empty ones. */
function joinContextParts(...parts: Array<string | null | undefined>): string | undefined {
  const text = parts.filter((p): p is string => !!p).join('\n\n');
  return text || undefined;
}

/** A turn's context with the Tools switch's note above it when the switch is off. */
export function withToolsSwitch(context: string | undefined, toolsEnabled: boolean): string | undefined {
  if (toolsEnabled) return context;
  return context ? `${TOOLS_OFF_TURN_CONTEXT}\n\n${context}` : TOOLS_OFF_TURN_CONTEXT;
}

async function runJsonRpcTurn(
  sender: EventContents,
  requestId: string,
  sessionId: string,
  userText: string,
  signal: AbortSignal,
  toolsEnabled: boolean,
  opts?: {
    profile?: string | null;
    agentSlug?: string | null;
    /** When false, skip sending hermes-chat:end (multi-turn channel wake). */
    emitEnd?: boolean;
    /** Edit / Retry: replace history from this durable user row onward. */
    truncate?: { rowId: number; confirmEmpty: boolean };
    /** Continue: the prompt is Boundary's instruction, stored hidden. */
    displayKind?: 'hidden';
    /**
     * Sent from the desktop's queue (run-control spec 2.4). If the session is still busy,
     * Hermes holds the prompt and runs it once the current turn releases; until this turn's
     * own `message.start`, the events on the session belong to the turn ahead of it.
     */
    queued?: boolean;
    /** Where to record who spoke; a room's stored id rather than the runtime id. */
    speakerKey?: string;
    /** The writing voice the speaker writes in, for the speaker event (a room member). */
    speakerVoiceName?: string | null;
    /**
     * Turn context for the model (a room's header), sent as `prompt.submit`'s `context`.
     * Put above the message text only when Hermes refuses it because a turn is running (4082).
     */
    context?: string;
    /** What the turn's debug-log lines say about it. */
    log?: TurnLogFields;
    /** Runs just before the prompt goes to Hermes; throwing sends nothing. */
    beforeSubmit?: () => void;
    /** Runs once Hermes has accepted the prompt, before the turn's end is returned. */
    onAccepted?: () => void | Promise<void>;
    /** A turn in a single chat, not a room wake: it carries Undo's restored-files note. */
    chatTurn?: boolean;
  }
): Promise<{
  assistantText: string;
  noReply?: HermesNoReply;
  submitted: boolean;
  /** How the turn ended, and how many tools it started. */
  finishReason?: string;
  complete?: MessageCompletePayload;
  toolCalls: number;
}> {
  const gateway = getHermesGatewaySession();
  await gateway.ensureConnected();
  // A turn stopped just before this one may still be winding down on Hermes; a submit
  // now would land on a busy session and be redirected or queued instead of run.
  await sessionSettled(sessionId);
  endLateCodingEvents(sessionId);

  const turnLog = startTurnLog(
    requestId,
    sessionId,
    opts?.log ?? {
      kind: 'hermes',
      trigger: 'sent',
      agent: opts?.agentSlug ?? null,
      profile: opts?.profile ?? null,
    }
  );
  let ended = false;
  let ending: { finishReason?: string; complete?: MessageCompletePayload } = {};
  let visibleTokens = 0;
  let toolTurn = 0;
  // What this turn ran, for the skill-write card and the turn log, and each call's start args.
  const turnToolNames: string[] = [];
  const toolStartArgs = new Map<string, Record<string, unknown>>();
  const openTools = new OpenToolCalls();
  const codingProgress = new CodingTurnProgress({ requestId, sessionId }, (event) =>
    send(sender, 'hermes-chat:coding-progress', event)
  );
  const codingStop = new CodingTurnStop(sessionId);
  // What this turn's tools sent out, kept as kinds, hosts and counts (boundary zones decision 10).
  const crossingCalls: TurnToolCall[] = [];
  let maxTurns: number | null = null;
  const startedAt = Date.now();
  let firstEventAt: number | null = null;
  let latestUsage: HermesChatUsageSnapshot | undefined;
  let resolveTurn: (() => void) | null = null;
  let assistantText = '';
  let noReply: HermesNoReply | undefined;
  let lastEvent: string | null = null;
  let lastEventAt: number | null = null;
  let hermesErrors = 0;
  const cadence = createStreamCadence();
  // Hermes's recovery ladder: which rung, and when it tries the provider again.
  let recovery: { cycle: number; total: number; until: number; provider?: string } | null = null;
  const emitEnd = opts?.emitEnd !== false;
  const profile = opts?.profile ?? null;
  // Cleared by this turn's message.start, or when Hermes says it ran the prompt right away.
  let waitingForDrain = opts?.queued === true;
  const agentSlug = opts?.agentSlug ?? null;

  try {
    maxTurns = await gateway.getMaxTurns(profile);
  } catch {
    maxTurns = null;
  }

  // With heartbeats, a quiet spell of about two missed beats means the stream was lost.
  let quietMs = TURN_QUIET_MS;
  try {
    const { heartbeatS } = await gateway.getTurnLiveness();
    if (heartbeatS != null) quietMs = Math.round(heartbeatS * TURN_QUIET_HEARTBEATS * 1000);
  } catch {
    /* optional: keep the plain quiet window */
  }

  const recoveryField = () => {
    if (!recovery) return {};
    const { until, ...rung } = recovery;
    return { recovery: { ...rung, retryInSec: Math.max(0, Math.ceil((until - Date.now()) / 1000)) } };
  };

  const markFirstEvent = () => {
    if (firstEventAt == null) firstEventAt = Date.now();
  };

  const endOnce = (finishReason?: string, complete?: MessageCompletePayload) => {
    if (ended) return;
    ended = true;
    ending = { finishReason, complete };
    codingProgress.turnEnded();
    try {
      recordSessionToolCrossings(sessionId, crossingCalls, new Date());
    } catch {
      /* a store write failing must not stop the turn's end */
    }
    if (visibleTokens === 0) {
      noReply = noReplyFor(finishReason, complete, signal);
    }
    // `message.complete` sends its own; without this a stopped turn stays on its last phase.
    if (finishReason !== 'stop') sendPhase(sender, { requestId, sessionId, phase: 'done' });
    const ttftSec =
      firstEventAt != null ? (firstEventAt - startedAt) / 1000 : null;
    const applied = getLastAppliedLlm();
    turnLog.end({
      ...turnOutcome(finishReason, complete, signal),
      firstEventAt,
      visibleTokens,
      toolCalls: toolTurn,
      toolNames: turnToolNames,
      lastEvent,
      lastEventMsAgo: lastEventAt != null ? Date.now() - lastEventAt : null,
      hermesErrors,
      cadence: cadence.summary(),
      inferenceSlot: applied?.slot ?? null,
      ...(applied ? { routed: Boolean(applied.routed) } : {}),
    });
    sendTurnStats(sender, {
      requestId,
      sessionId,
      prompt: latestUsage?.prompt ?? null,
      generated: latestUsage?.completion ?? null,
      visible: visibleTokens > 0 ? visibleTokens : null,
      ttftSec,
      avgTps: latestUsage?.avgTps ?? null,
    });
    if (emitEnd) {
      send(sender, 'hermes-chat:end', {
        requestId,
        sessionId,
        finishReason,
        ...(noReply ? { noReply } : {}),
        ...(finishReason === 'stop' ? { endedAt: markEnded(requestId) } : {}),
      });
    }
    resolveTurn?.();
  };

  const turnDone = new Promise<void>((resolve) => {
    resolveTurn = resolve;
  });

  // A slow local model can run a turn for far longer than any fixed cap, and an unpatched
  // Hermes sends nothing while one long model call is in flight. So a quiet turn only ends
  // once Hermes itself says the session is no longer working (or stops answering).
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  let failedChecks = 0;
  const checkQuiet = async () => {
    quietTimer = null;
    if (ended || signal.aborted) return;
    let status: string | null = null;
    let keep: boolean;
    try {
      status = await gateway.getLiveStatus(sessionId, profile);
      failedChecks = 0;
      keep = status != null && status !== 'idle';
    } catch {
      failedChecks += 1;
      keep = failedChecks < TURN_QUIET_CHECK_FAILURES;
    }
    if (ended || signal.aborted) return;
    lagLog(
      {
        proc: 'main',
        kind: 'turn-quiet',
        requestId,
        status,
        failedChecks,
        elapsedS: Math.round((Date.now() - startedAt) / 1000),
        outcome: keep ? 'still-running' : 'ended',
      },
      true
    );
    turnLog.note('turn quiet check', { status, failedChecks, keep, lastEvent });
    if (keep) armQuiet();
    else endOnce('timeout');
  };
  const armQuiet = () => {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = ended ? null : setTimeout(() => void checkQuiet(), quietMs);
  };

  // Stopped during the set-up above: nothing reached Hermes, and the abort listener below
  // would never fire for a signal that has already aborted.
  if (signal.aborted) {
    endOnce('cancel');
    return { assistantText, ...(noReply ? { noReply } : {}), submitted: false, ...ending, toolCalls: toolTurn };
  }

  const unsubscribe: Array<() => void> = [];
  /**
   * Listen for `name` on this turn's session only (an event with no session id counts). Each
   * listener states its guards: `skipWhileDraining` ignores the event while a queued send waits
   * for the turn ahead, whose events these are; `skipAfterEnd` ignores it once the turn was
   * stopped or ended; `rearm` restarts the quiet timer.
   */
  const onTurnEvent = (
    name: string,
    guards: { skipWhileDraining: boolean; skipAfterEnd: boolean; rearm: boolean },
    handler: (event: { session_id?: string; payload?: unknown }) => void
  ): void => {
    unsubscribe.push(
      gateway.on(name, (event) => {
        if (guards.skipWhileDraining && waitingForDrain) return;
        if (guards.skipAfterEnd && (signal.aborted || ended)) return;
        if (event.session_id && event.session_id !== sessionId) return;
        if (guards.rearm) armQuiet();
        handler(event);
      })
    );
  };
  /** A phase event with the fields every phase of this turn carries. */
  const phase = (name: HermesChatPhaseEvent['phase'], extra: Partial<HermesChatPhaseEvent> = {}): void =>
    sendPhase(sender, {
      requestId,
      sessionId,
      phase: name,
      elapsedSec: Math.floor((Date.now() - startedAt) / 1000),
      maxTurns: maxTurns ?? undefined,
      ...extra,
    });

  // Which Hermes event a turn saw last, so a stuck turn's log says where it stopped.
  for (const name of TURN_LOGGED_EVENTS) {
    onTurnEvent(name, { skipWhileDraining: false, skipAfterEnd: false, rearm: false }, () => {
      lastEvent = name;
      lastEventAt = Date.now();
      if (name === 'error') {
        hermesErrors += 1;
        turnLog.note('turn hermes error event', { visibleTokens });
      }
    });
  }

  if (agentSlug) {
    send(sender, 'hermes-chat:speaker', {
      requestId,
      sessionId,
      agentSlug,
      ...(opts?.speakerVoiceName ? { writingVoiceName: opts.speakerVoiceName } : {}),
    });
  }

  phase('preparing', { elapsedSec: 0 });

  // A queued send's own turn starts: from here the session's events are this turn's.
  onTurnEvent('message.start', { skipWhileDraining: false, skipAfterEnd: false, rearm: false }, () => {
    if (!waitingForDrain) return;
    waitingForDrain = false;
    turnLog.note('queued turn started', {});
  });

  const takeText = (delta: string): void => {
    recovery = null;
    markFirstEvent();
    assistantText += delta;
    cadence.add(delta.length, Date.now());
    visibleTokens += delta.length > 0 ? Math.max(1, Math.ceil(delta.length / 4)) : 0;
    send(sender, 'hermes-chat:chunk', { requestId, delta, agentSlug });
  };

  // The guards most of this turn's events take.
  const live = { skipWhileDraining: true, skipAfterEnd: true, rearm: true };

  onTurnEvent('message.delta', live, (event) => {
    const payload = event.payload as { text?: string } | undefined;
    const delta = payload?.text ?? '';
    if (!delta) return;
    takeText(delta);
    phase('generating', { visibleTokens, usage: latestUsage });
  });

  // Also after Stop: Hermes's completion of a stopped turn still sends the final phase, and
  // endOnce runs only once. The quiet timer stops with the turn, so nothing to rearm.
  onTurnEvent('message.complete', { skipWhileDraining: true, skipAfterEnd: false, rearm: false }, (event) => {
    const complete = event.payload as MessageCompletePayload | undefined;
    const finalText = unstreamedFinalText(complete);
    if (visibleTokens === 0 && finalText && !ended && !signal.aborted) takeText(finalText);
    phase('done', { visibleTokens, usage: latestUsage });
    endOnce('stop', complete);
  });

  onTurnEvent('session.usage', live, (event) => {
    const payload = event.payload as { usage?: Record<string, unknown> } | undefined;
    const usage: HermesChatUsageSnapshot | undefined = payload?.usage
      ? mapUsageSnapshot(payload.usage)
      : undefined;
    if (usage) latestUsage = usage;
    if (visibleTokens === 0 && openTools.running && !recovery) {
      phase('tool', { toolName: openTools.running, toolTurn, usage });
      return;
    }
    phase(visibleTokens > 0 && !recovery ? 'generating' : 'preparing', {
      visibleTokens,
      usage,
      ...recoveryField(),
    });
  });

  onTurnEvent('status.update', live, (event) => {
    const notice = parseRecoveryNotice(event.payload);
    if (!notice) return;
    const applied = soleAppliedModel(routerKeyFor(sessionId));
    recovery = {
      cycle: notice.cycle,
      total: notice.total,
      until: Date.now() + notice.retryInSec * 1000,
      ...(applied
        ? { provider: applied.slot === 'local' ? 'Your local model' : inferenceSlotLabel(applied.slot) }
        : {}),
    };
    turnLog.note('turn recovery wait', { cycle: notice.cycle, total: notice.total, waitS: notice.retryInSec });
    phase('preparing', { usage: latestUsage, ...recoveryField() });
  });

  // The model is answering after a wait; its thinking comes before any text. Skipping it after
  // Stop or the end changes nothing: only the ticker and phases read `recovery`, and they stop
  // with the turn. It doesn't rearm the quiet timer, as before (BD-0021 left that as it was).
  onTurnEvent('reasoning.delta', { skipWhileDraining: true, skipAfterEnd: true, rearm: false }, () => {
    recovery = null;
  });

  // Hermes ends a turn idle for too long itself, so a heartbeat only says the stream is alive.
  // That holds while a queued send waits for the turn ahead too: the session is alive, so the
  // heartbeat counts while draining, on purpose.
  onTurnEvent('turn.heartbeat', { skipWhileDraining: false, skipAfterEnd: true, rearm: true }, () => undefined);

  onTurnEvent('tool.start', live, (event) => {
    recovery = null;
    markFirstEvent();
    toolTurn += 1;
    const tool = toolPayload(event.payload, toolTurn);
    turnToolNames.push(tool.name);
    crossingCalls.push({ name: tool.name, args: tool.args });
    openTools.start(tool);
    if (tool.args) toolStartArgs.set(tool.toolId, tool.args);
    noteHostCallStart(gateway.storedSessionId(sessionId), requestId, tool.name, tool.args);
    codingProgress.toolStarted(tool);
    codingStop.toolStarted(tool);
    phase('tool', { toolName: tool.name, toolTurn, usage: latestUsage });
    sendTool(sender, {
      requestId,
      sessionId,
      toolId: tool.toolId,
      name: tool.name,
      status: 'running',
      turn: toolTurn,
      maxTurns: maxTurns ?? undefined,
      args: tool.args,
      paths: tool.paths,
    });
  });

  onTurnEvent('tool.generating', live, (event) => {
    const payload = event.payload as { name?: string } | undefined;
    sendTool(sender, {
      requestId,
      sessionId,
      toolId: `generating-${payload?.name ?? 'tool'}`,
      name: payload?.name ?? 'tool',
      status: 'generating',
      turn: toolTurn || undefined,
      maxTurns: maxTurns ?? undefined,
    });
  });

  onTurnEvent('tool.complete', live, (event) => {
    const tool = { ...toolPayload(event.payload, toolTurn), toolId: openTools.complete(event.payload, `tool-${toolTurn}`) };
    sendTool(sender, {
      requestId,
      sessionId,
      toolId: tool.toolId,
      name: tool.name,
      status: 'done',
      turn: toolTurn || undefined,
      maxTurns: maxTurns ?? undefined,
      args: tool.args,
      summary: tool.summary ?? tool.resultText,
      result: tool.resultText,
      durationSec: tool.durationSec,
      paths: tool.paths,
    });
    codingProgress.toolCompleted(tool, toolStartArgs.get(tool.toolId));
    codingStop.toolCompleted(tool, toolStartArgs.get(tool.toolId));
    onToolComplete({
      sender,
      requestId,
      sessionId,
      profile,
      turnToolNames: [...turnToolNames],
      startArgs: toolStartArgs.get(tool.toolId),
      tool,
    });
  });

  const onAbort = () => {
    if (!ended) {
      settleInterruptedTurn(
        sessionId,
        signal.reason === 'interrupted' ? 'interrupted' : 'stopped',
        assistantText.trim().length > 0
      );
      // While a queued send waits, the session's tools belong to the turn ahead.
      if (!waitingForDrain) {
        codingStop.turnStopped((name, handler) =>
          gateway.on(name, (event) => {
            if (!event.session_id || event.session_id === sessionId) handler(toolPayload(event.payload, toolTurn));
          })
        );
      }
    }
    void gateway.cancelPrompt(sessionId);
    endOnce('cancel');
  };
  signal.addEventListener('abort', onAbort);

  // While a tool runs the phase stays `tool`: the chat clears the turn's tool cards on `preparing`.
  // It is still sent, because a chat reopened meanwhile has no phase until one arrives.
  const preparingTicker = setInterval(() => {
    if (ended || signal.aborted || (visibleTokens > 0 && !recovery)) return;
    if (openTools.running && !recovery) {
      phase('tool', { toolName: openTools.running, toolTurn, usage: latestUsage });
      return;
    }
    phase('preparing', { usage: latestUsage, ...recoveryField() });
  }, 1000);

  armQuiet();

  try {
    const submitOpts = {
      truncate: opts?.truncate,
      ...(opts?.displayKind ? { displayKind: opts.displayKind } : {}),
      ...(opts?.queued ? { queued: true } : {}),
    };
    const storedId = gateway.storedSessionId(sessionId);
    const restoredNote = opts?.chatTurn ? peekHostRestoredNote(storedId) : null;
    const context = joinContextParts(withToolsSwitch(opts?.context, toolsEnabled), restoredNote);
    let submitted: { status: string | null };
    opts?.beforeSubmit?.();
    if (context) {
      try {
        submitted = await gateway.submitPrompt(sessionId, userText, { ...submitOpts, context });
      } catch (err) {
        // 4082: a turn is still running, and context can't be queued. Send it inline instead.
        if ((err as { code?: unknown })?.code !== CONTEXT_TURN_RUNNING) throw err;
        submitted = await gateway.submitPrompt(sessionId, `${context}\n\n${userText}`, submitOpts);
      }
    } else {
      submitted = await gateway.submitPrompt(sessionId, userText, submitOpts);
    }
    // Never rejects; the save finishes in the background.
    if (restoredNote) void getHostChanges().consumeRestoredNote(storedId, restoredNote);
    // Ran at once (the session was idle): nothing ahead of this turn to wait out.
    if (waitingForDrain && submitted.status !== 'queued') waitingForDrain = false;
    if (opts?.queued) turnLog.note('queued submit', { status: submitted.status });
    await opts?.onAccepted?.();
    if (!ended && !signal.aborted) {
      await turnDone;
    }
  } catch (err) {
    turnLog.end({ outcome: 'failed', error: err, visibleTokens, toolCalls: toolTurn, toolNames: turnToolNames });
    throw err;
  } finally {
    codingProgress.turnEnded();
    if (quietTimer) clearTimeout(quietTimer);
    clearInterval(preparingTicker);
    signal.removeEventListener('abort', onAbort);
    for (const unsub of unsubscribe) unsub();
  }

  if (agentSlug && assistantText.trim()) {
    appendSessionSpeaker(opts?.speakerKey ?? sessionId, agentSlug);
  }

  return { assistantText, ...(noReply ? { noReply } : {}), submitted: true, ...ending, toolCalls: toolTurn };
}

/**
 * The reply Hermes put only in `message.complete`: a completed turn's `text` when nothing streamed
 * it. A tool-loop guardrail halt (`agent/turn_tool_round.py`) writes its explanation as the final
 * response and streams it only while the stream isn't held, and `tui_gateway/prompt_turn.py` sends
 * `final_response` as the completion's `text`. Error turns keep their own line (`noReplyFor`), and
 * a reply already shown as interim commentary (`response_previewed`) isn't repeated.
 */
export function unstreamedFinalText(complete: MessageCompletePayload | undefined): string | null {
  if (!complete || complete.status !== 'complete' || complete.response_previewed) return null;
  const text = typeof complete.text === 'string' ? complete.text : '';
  return text.trim() ? text : null;
}

/** Why a turn that streamed no text ended, from how it ended and Hermes's completion. */
export function noReplyFor(
  finishReason: string | undefined,
  complete: MessageCompletePayload | undefined,
  signal: AbortSignal
): HermesNoReply {
  if (finishReason === 'cancel') {
    return { reason: signal.reason === 'interrupted' ? 'interrupted' : 'stopped' };
  }
  if (finishReason === 'timeout') return { reason: 'timeout' };
  const error = [complete?.error, complete?.failure_reason].find(
    (e): e is string => typeof e === 'string' && e.trim().length > 0
  );
  if (complete?.status === 'error') return { reason: 'failed', ...(error ? { error } : {}) };
  if (complete?.status === 'interrupted') return { reason: 'halted' };
  return { reason: 'empty' };
}

/** Re-read the transcript right before an Edit / Retry cut and plan against it. */
async function planRewindForSession(
  sessionId: string,
  request: HermesChatRewindRequest
): Promise<RewindPlan> {
  try {
    const history = await getHermesGatewaySession().getSessionHistory(sessionId);
    return planRewind(history, request);
  } catch {
    return { kind: 'refuse', code: 'rewind-unsupported', error: REWIND_UNSUPPORTED_MESSAGE };
  }
}

function resolveChannel(sessionId: string | null | undefined) {
  return channelForSession(sessionId);
}

function touchChannelUpdatedAt(channel: NonNullable<ReturnType<typeof resolveChannel>>): void {
  upsertStoredChannel({
    ...channel,
    updatedAt: new Date().toISOString(),
  });
}

async function runChannelWakeTurns(
  sender: EventContents,
  requestId: string,
  sessionId: string,
  userText: string,
  signal: AbortSignal,
  toolsEnabled: boolean,
  memberSlugs: string[],
  wakeSlugs: string[],
  /** The room's stored id: posts and speakers are kept there, not under the runtime id. */
  roomKey: string = sessionId,
  channelSlug: string = 'room',
  /** The message's voice chip and the room's kept voice (ADR 0056 §7). */
  voices: { chipVoiceId: string | null; keptVoiceId: string | null } = { chipVoiceId: null, keptVoiceId: null },
  /** Around the first member's prompt. Throwing from `beforeSubmit` sends nothing. */
  submit: { beforeSubmit?: () => void; onAccepted?: () => void | Promise<void> } = {}
): Promise<Array<string | null>> {
  /** Each submitted member's writing voice, in order, for the reply notes. */
  const voiceNames: Array<string | null> = [];
  const agents = listStoredAgents();
  const members = agents.filter((a) => memberSlugs.includes(a.slug));
  const backlog = consumeUnconsumedPosted(roomKey);

  let first = true;
  let lastSpeaker: Pick<AgentProfile, 'displayName' | 'handle'> | null = null;
  const spoken = new Set<string>();
  const queue = [...wakeSlugs];
  const mentioned = new Set(wakeSlugs);

  while (queue.length > 0 && !signal.aborted) {
    const slug = queue.shift()!;
    if (spoken.has(slug)) continue;
    spoken.add(slug);
    const agent = getStoredAgent(slug) ?? members.find((m) => m.slug === slug);
    const display = agent?.displayName ?? slug;
    const isFirst = first;
    first = false;
    const speaker = agent ?? { displayName: display, handle: display };
    const header = buildChannelHeader(channelSlug, members, speaker, isFirst ? null : lastSpeaker);
    const promptText = isFirst
      ? buildChannelWakePrompt(backlog, userText)
      : `@${display} — please respond to the room.`;
    const soul = await readAgentSoul(slug);
    const soulHash = soul ? createHash('sha256').update(soul).digest('hex').slice(0, 16) : null;
    const soulIsNew = soulHash !== null && getRoomSoulSent(roomKey, slug) !== soulHash;
    const base = [
      header,
      ...(soul ? [buildMemberSoulContext(speaker, soulIsNew ? soul : null)] : []),
      ...(getOrchestratorRecord()?.slug === slug ? [buildOrchestratorRoomNote(speaker)] : []),
    ].join('\n\n');
    // The member's voice gets what is left under the stack's cap on client context.
    const voice = await writingVoiceRoomPart({
      roomKey,
      memberSlug: slug,
      memberName: display,
      chipVoiceId: voices.chipVoiceId,
      keptVoiceId: voices.keptVoiceId,
      // runJsonRpcTurn puts the Tools switch's note above the context when the switch is off.
      budget:
        CLIENT_CONTEXT_MAX_CHARS -
        base.length -
        2 -
        (toolsEnabled ? 0 : TOOLS_OFF_TURN_CONTEXT.length + 2),
    });
    const context = voice.text ? `${base}\n\n${voice.text}` : base;
    voiceNames.push(voice.voiceName);

    const { assistantText, submitted } = await runJsonRpcTurn(
      sender,
      requestId,
      sessionId,
      promptText,
      signal,
      toolsEnabled,
      {
        // The room's session belongs to the default profile, so every member's turn runs
        // there; the agent's profile would also hide the turn from session.live_status.
        profile: null,
        agentSlug: slug,
        emitEnd: false,
        // Chunks carry agentSlug; the renderer starts a new speaker's section from it.
        speakerKey: roomKey,
        speakerVoiceName: voice.voiceName,
        ...(isFirst ? submit : {}),
        context,
        log: {
          kind: 'channel',
          trigger: mentioned.has(slug) ? 'woken' : 'chain-woken',
          agent: slug,
          profile: null,
          speaker: slug,
          ...(voice.log ? { voice: voice.log } : {}),
        },
      }
    );
    // Only a turn that reached Hermes saw the soul and guide; a stop during set-up didn't.
    if (submitted && soulIsNew && soulHash) setRoomSoulSent(roomKey, slug, soulHash);
    if (submitted && voice.sentHash) setRoomVoiceSent(roomKey, slug, voice.sentHash);

    lastSpeaker = speaker;
    // Chain-wake: parse reply for other members (not the speaker).
    const next = parseMemberMentions(assistantText, members).filter(
      (s) => s !== slug && !spoken.has(s) && !queue.includes(s)
    );
    queue.push(...next);
  }

  send(sender, 'hermes-chat:end', { requestId, sessionId, finishReason: 'stop', endedAt: markEnded(requestId) });
  return voiceNames;
}

/**
 * The last list the gateway gave. A call that fails reuses it, so those chats don't drop
 * out of the rail until the next refresh.
 */
let lastGatewaySessions: HermesChatThreadSummary[] | null = null;

/**
 * WebUI's list (all its chats, ~0.5MB). WebUI rebuilds it after every session change, which
 * can take over a second, so only the first chat list waits for it. Later lists use this
 * copy and refresh it in the background after Hermes says sessions changed, or once it is
 * a minute old; a refresh that brings anything new asks the windows to list again. A
 * failed or timed-out refresh keeps the copy.
 */
const WEBUI_MAX_AGE_MS = 60_000;
/** After sessions.changed, refresh at most this often (they come in bursts during replies). */
const WEBUI_CHANGED_MIN_AGE_MS = 10_000;
let webuiCache: { list: HermesChatThreadSummary[]; fetchedAt: number } | null = null;
let webuiChanged = false;
let webuiFetch: Promise<HermesChatThreadSummary[] | null> | null = null;

onHermesSessionsChanged(() => {
  webuiChanged = true;
});

function fetchWebuiList(): Promise<HermesChatThreadSummary[] | null> {
  if (webuiFetch) return webuiFetch;
  // Cleared at the start, so a change during the fetch asks for another one.
  webuiChanged = false;
  webuiFetch = listWebuiSessions()
    .then((list) => {
      if (list) webuiCache = { list, fetchedAt: Date.now() };
      return list;
    })
    .finally(() => {
      webuiFetch = null;
    });
  return webuiFetch;
}

function webuiSignature(list: HermesChatThreadSummary[]): string {
  return JSON.stringify(list.map((t) => [t.id, t.title, t.updatedAt, t.cwd]));
}

/** WebUI's chats for one chat list: waits only when there is no copy yet. */
async function webuiSessionsForList(
  timing: Record<string, unknown>
): Promise<HermesChatThreadSummary[] | null> {
  if (!webuiCache) {
    const started = performance.now();
    const list = await fetchWebuiList();
    timing.webuiMs = roundTenth(performance.now() - started);
    return list;
  }
  const cached = webuiCache;
  const age = Date.now() - cached.fetchedAt;
  timing.webuiAgeS = Math.round(age / 1000);
  if (!webuiFetch && (age > WEBUI_MAX_AGE_MS || (webuiChanged && age > WEBUI_CHANGED_MIN_AGE_MS))) {
    timing.webuiRefresh = webuiChanged ? 'changed' : 'age';
    const started = performance.now();
    void fetchWebuiList().then((list) => {
      const changed = Boolean(list) && webuiSignature(list!) !== webuiSignature(cached.list);
      lagLog({
        proc: 'main',
        kind: 'webui-list-refresh',
        ms: roundTenth(performance.now() - started),
        webui: list?.length ?? null,
        changed,
      });
      if (changed) broadcastSessionsChanged();
    });
  }
  return cached.list;
}

/**
 * One list at a time. The fallback poll and sessions.changed bursts used to stack dozens of
 * lists. A call made while one runs waits for a single follow-up list that starts after it,
 * so it never gets a result fetched before a change it just made.
 */
let listing: Promise<HermesChatListThreadsResult> | null = null;
let queuedListing: Promise<HermesChatListThreadsResult> | null = null;

export function listHermesChatThreads(): Promise<HermesChatListThreadsResult> {
  if (!listing) {
    listing = listHermesChatThreadsOnce().finally(() => {
      listing = null;
    });
    return listing;
  }
  queuedListing ??= listing.then(
    () => {
      queuedListing = null;
      return listHermesChatThreads();
    },
    () => {
      queuedListing = null;
      return listHermesChatThreads();
    }
  );
  return queuedListing;
}

async function listHermesChatThreadsOnce(): Promise<HermesChatListThreadsResult> {
  const t0 = performance.now();
  const timing: Record<string, unknown> = {};
  const since = (from: number) => roundTenth(performance.now() - from);
  try {
    // Best-effort: project WebUI JSON chats into state.db so session.list sees them.
    await ensureHermesWebuiSyncToInsights();
  } catch {
    /* optional */
  }
  timing.webuiSyncMs = since(t0);

  try {
    const gateway = getHermesGatewaySession();
    const fetched = performance.now();
    const [gatewayListed, agentChats, webuiListed] = await Promise.all([
      gateway
        .listSessions()
        .then((list) => {
          timing.gatewayMs = since(fetched);
          return list;
        })
        .catch((err: unknown): null => {
          timing.gatewayMs = since(fetched);
          timing.gatewayError = errorText(err);
          return null;
        }),
      listAgentChats().then((chats) => {
        timing.agentsMs = since(fetched);
        return chats;
      }),
      webuiSessionsForList(timing),
    ]);
    if (gatewayListed) lastGatewaySessions = gatewayListed;
    timing.gatewayStale = !gatewayListed && Boolean(lastGatewaySessions);
    timing.gateway = gatewayListed?.length ?? null;
    timing.webui = webuiListed?.length ?? null;
    timing.agents = agentChats.agents;
    timing.agentsMissed = agentChats.missed;
    timing.agentChats = agentChats.threads.length;
    const defaultSessions = gatewayListed ?? lastGatewaySessions ?? [];
    const inDefault = new Set(defaultSessions.map((s) => s.id));
    const gatewaySessions = [
      ...defaultSessions,
      ...agentChats.threads.filter((t) => !inDefault.has(t.id)),
    ].map(withLastSend);
    const webuiSessions = webuiListed ?? [];
    // Rooms that still hold a dead runtime id move to their stored session. Only with a
    // real list: an empty one from a failed call would look like every room is gone. Rooms run
    // in the default profile, so agents' chats are left out.
    if (gatewayListed) {
      reconcileChannelSessions(gatewayListed, (id) => gateway.storedSessionId(id));
    }

    // When gateway.listSessions succeeds (even empty), merge with WebUI.
    const merged = performance.now();
    const storedIdOf = (id: string) => gateway.storedSessionId(id);
    const sessions = withFailedChats(
      withUnlistedChannels(
        withUnlistedNewChats(
          // Writing voice calibrations run on hidden sessions; WebUI's list may not honour that.
          mergeHermesThreadLists(gatewaySessions, webuiSessions).filter(
            (t) => !isWritingVoiceCalibrationSession(storedIdOf(t.id)) && !isWritingVoiceCalibrationSession(t.id)
          ),
          storedIdOf
        ),
        storedIdOf
      ),
      storedIdOf
    );
    const rows = withHeldChats(sessions, storedIdOf);
    const onlyWebui = webuiOnlySessionIds(gatewaySessions, webuiSessions);
    webuiOnlyThreadIds.clear();
    for (const id of onlyWebui) webuiOnlyThreadIds.add(id);

    localThreads.clear();
    for (const s of rows) {
      rememberThread(s);
    }
    const threads = fileThreads(annotateThreadsWithAgents(withBranchInfo(rows)));
    timing.mergeMs = since(merged);
    lagLog({
      proc: 'main',
      kind: 'chat-list-timing',
      ms: since(t0),
      threads: threads.length,
      ...timing,
    });
    return { success: true, threads };
  } catch (err) {
    // Gateway and WebUI failures are caught above, so this is a bug in Boundary's own code.
    return { success: false, threads: [], error: errorText(err) };
  }
}

/** `session.list` has no last-activity time, so a send from Boundary dates the chat when it is later. */
function withLastSend(thread: HermesChatThreadSummary): HermesChatThreadSummary {
  return { ...thread, updatedAt: laterDate(thread.updatedAt, getSessionLastSentAt(thread.id) ?? undefined) };
}

function withBranchInfo(threads: HermesChatThreadSummary[]): HermesChatThreadSummary[] {
  return threads.map((thread) => {
    const branch = getSessionBranch(thread.id);
    return branch ? { ...thread, branch } : thread;
  });
}

/**
 * Branch: a new chat seeded with the visible messages up to the cut (text only until
 * upstream can fork at a row, CR 0001 R2). It keeps the parent's agent and chat
 * inference override. It is never a standing DM: a Hermes chat when the parent was one,
 * otherwise a side chat with the parent's agent (ADR 0023).
 */
export async function branchHermesChat(
  payload: HermesChatBranchPayload
): Promise<HermesChatBranchResult> {
  const seed = payload.seed.filter((m) => m.content.trim().length > 0);
  if (!payload.parentSessionId || seed.length === 0) {
    return { success: false, error: 'Nothing to branch from yet.' };
  }
  const agentSlug =
    payload.agentSlug?.trim() ||
    getSessionAgentSlug(payload.parentSessionId) ||
    BUILTIN_ASSISTANT_SLUG;
  const parentTitle = payload.parentTitle?.trim() || titleFromMessages(seed);
  const title = `${parentTitle} · branch`;
  try {
    const gateway = getHermesGatewaySession();
    // Lineage must name the parent's stored row; Boundary often holds its runtime id.
    const parentStoredId = gateway.storedSessionId(payload.parentSessionId);
    const runtimeId = await gateway.createSessionWithSeed({
      title,
      messages: seed.map((m) => ({ role: m.role, content: m.content })),
      profile: resolveProfileForAgent(agentSlug),
      parentSessionId: parentStoredId,
    });
    // Open the branch by its stored id: resume finds the seeded row (or reuses the live
    // session), and it is the id later session lists use.
    const id = gateway.storedSessionId(runtimeId);
    const branch: HermesChatBranchInfo = {
      parentId: parentStoredId,
      parentTitle,
      seededCount: seed.length,
      branchedAt: new Date().toISOString(),
    };
    for (const key of distinctIds([id, runtimeId])) {
      setSessionAgentSlug(key, agentSlug);
      copySessionInference(payload.parentSessionId, key);
      setSessionBranch(key, branch);
    }
    // A branch starts where its parent lives; a DM's side chat, in the DM's folder (0024).
    const projectId = conversationProjectId(payload.parentSessionId);
    setConversationProjectId([id, runtimeId], projectId);
    const thread: HermesChatThreadSummary = {
      id,
      title,
      updatedAt: branch.branchedAt,
      createdAt: branch.branchedAt,
      source: 'boundary',
      agentSlug,
      kind: agentSlug === BUILTIN_ASSISTANT_SLUG ? 'hermes' : 'side',
      branch,
      projectId,
    };
    rememberThread(thread);
    return { success: true, thread };
  } catch (err) {
    return {
      success: false,
      error: errorText(err, 'Could not create the branch.'),
    };
  }
}

/**
 * A send that had no gateway session yet (or only an offline placeholder) just got one.
 * A session replacing one of the agent's threads (a placeholder, or one Hermes never stored)
 * takes that thread's place in its scope; a personality without a Home thread claims it as one.
 * Anything else keeps its kind: a Hermes chat, or a side chat (ADR 0023, quiet start decision 9).
 */
export function claimNewSession(
  agentSlug: string,
  sessionId: string,
  replacing?: string
): HermesConversationKind {
  // Its stored id is what lists and the thread pointers use; record the agent under it too.
  const stored = storedIdFor(sessionId);
  if (stored !== sessionId) setSessionAgentSlug(stored, agentSlug);
  const scope = claimScope(agentSlug, replacing);
  if (scope !== undefined) setAgentThreadId(agentSlug, scope, stored);
  return conversationKindFor(sessionId, agentSlug);
}

/**
 * The scope whose thread a new session for this agent (replacing `replacing`) becomes: the
 * replaced thread's, else Home when the agent has no Home thread. Undefined: none.
 */
function claimScope(agentSlug: string, replacing?: string): AgentThreadScope | undefined {
  if (agentSlug === BUILTIN_ASSISTANT_SLUG) return undefined;
  const replaced = replacing ? agentThreadOf(replacing) : null;
  if (replaced?.agentSlug === agentSlug) return replaced.scope;
  return getAgentThreadId(agentSlug, null) ? undefined : null;
}

/** Session options for a send that starts an agent's session: a thread gets its history budget. */
function newSessionOpts(
  agentSlug: string,
  profile: string | null,
  replacing?: string
): { profile: string | null; historyBudget?: number } {
  return claimScope(agentSlug, replacing) !== undefined
    ? { profile, historyBudget: DM_HISTORY_BUDGET }
    : { profile };
}

/**
 * A new titled chat with the built-in agent, filed under `projectId` (the rail's project).
 * Never touches any DM (ADR 0023, 0024).
 */
export async function createHermesChat(
  payload: HermesCreateHermesChatPayload = {}
): Promise<HermesChatCreateThreadResult> {
  const agentSlug = BUILTIN_ASSISTANT_SLUG;
  const projectId = payload.projectId ?? null;
  try {
    const gateway = getHermesGatewaySession();
    // 'New chat' is only a placeholder: Hermes titles the chat from its first turn, and
    // refuses a title another session already holds.
    const runtimeId = await gateway.createSessionWithSeed({ profile: null });
    const id = storedIdFor(runtimeId);
    for (const key of distinctIds([id, runtimeId])) setSessionAgentSlug(key, agentSlug);
    setConversationProjectId([id, runtimeId], projectId);
    const now = new Date().toISOString();
    const thread: HermesChatThreadSummary = {
      id,
      title: 'New chat',
      updatedAt: now,
      createdAt: now,
      source: 'boundary',
      agentSlug,
      kind: 'hermes',
      projectId,
    };
    rememberThread(thread);
    unlistedNewChats.set(id, thread);
    return { success: true, thread };
  } catch (err) {
    return { success: false, error: unreachableError(agentSlug, err) };
  }
}

/** Hermes takes titles up to 100 characters; the rest is room for a number. */
const RUN_CHAT_TITLE_MAX = 94;

/**
 * `title`, numbered when another chat has it: Hermes keeps titles unique, drops one it can't give,
 * and names the chat from its first turn instead. A clash with a chat not listed ends that way.
 */
async function freeChatTitle(title: string): Promise<string> {
  const base = title.replace(/\s+/g, ' ').slice(0, RUN_CHAT_TITLE_MAX).trim();
  let taken: Set<string>;
  try {
    taken = new Set((await getHermesGatewaySession().listSessions()).map((session) => session.title));
  } catch {
    return base;
  }
  if (!taken.has(base)) return base;
  let number = 2;
  while (taken.has(`${base} (${number})`)) number += 1;
  return `${base} (${number})`;
}

/**
 * A new chat for a plan's run, with the plan chat's agent, project and model. The project brings its
 * privacy lock, so the run reaches no model the plan's chat couldn't. Returns the stored id.
 */
export async function createPlanRunChat(input: {
  planChatId: string;
  title: string;
  signal: AbortSignal;
}): Promise<string> {
  const { planChatId, signal } = input;
  const planIds = sessionIdsOf(planChatId);
  const agentSlug = planIds.map(getSessionAgentSlug).find(Boolean) ?? BUILTIN_ASSISTANT_SLUG;
  const title = await freeChatTitle(input.title);
  signal.throwIfAborted();
  const runtimeId = await getHermesGatewaySession().createSessionWithSeed({
    title,
    profile: resolveProfileForAgent(agentSlug),
  });
  // Stopped meanwhile: Hermes stores no session until its first prompt, so there is nothing to undo.
  signal.throwIfAborted();
  const id = storedIdFor(runtimeId);
  const modelFrom = planIds.find((from) => getSessionInference(from));
  for (const key of distinctIds([id, runtimeId])) {
    setSessionAgentSlug(key, agentSlug);
    if (modelFrom) copySessionInference(modelFrom, key);
  }
  const projectId = conversationProjectId(planChatId);
  setConversationProjectId([id, runtimeId], projectId);
  const now = new Date().toISOString();
  const thread: HermesChatThreadSummary = {
    id,
    title,
    updatedAt: now,
    createdAt: now,
    source: 'boundary',
    agentSlug,
    kind: agentSlug === BUILTIN_ASSISTANT_SLUG ? 'hermes' : 'side',
    projectId,
  };
  rememberThread(thread);
  unlistedNewChats.set(id, thread);
  broadcastSessionsChanged();
  return id;
}

/**
 * A personality's thread for a scope (ADR 0023, quiet start decision 9): its Home thread, or its
 * thread in a project. Returns the stored session when Hermes still has it. A Home thread Hermes
 * can't find (an empty session it never stored) is repaired: the agent's newest real
 * conversation that isn't one of its threads becomes it. Otherwise, and for a project thread the
 * first time, a placeholder that the first send turns into a session (claimNewSession), so no
 * empty session is made up front. A project thread works in its project (ADR 0024 §2).
 */
export async function openAgentDm(
  payload: HermesOpenAgentDmPayload
): Promise<HermesOpenAgentDmResult> {
  const agentSlug = payload.agentSlug?.trim();
  if (!agentSlug) return { success: false, error: 'Missing agent.' };
  if (agentSlug === BUILTIN_ASSISTANT_SLUG) {
    return { success: false, error: 'The built-in agent has chats, not a DM.' };
  }
  const agent = getStoredAgent(agentSlug);
  if (!agent) return { success: false, error: 'That agent no longer exists.' };
  // A project that is gone has no thread to open; the Home thread stands in.
  const scope: AgentThreadScope =
    payload.projectId && getStoredHermesProject(payload.projectId) ? payload.projectId : null;
  const asThread = (thread: HermesChatThreadSummary): HermesChatThreadSummary => ({
    ...thread,
    agentSlug,
    kind: 'dm',
    agentScope: scope,
  });

  const standing = getAgentThreadId(agentSlug, scope);
  // A placeholder is an empty thread: at Home the agent's real conversation, if any, comes first.
  const placeholder = standing ? dmPlaceholderIds.has(standing) : false;
  if (standing && !placeholder && !(await isMissingSession(standing, agentSlug))) {
    const known = localThreads.get(standing);
    return {
      success: true,
      created: false,
      thread: asThread({
        ...(known ?? { id: standing, title: agent.displayName }),
        projectId: conversationProjectId(standing),
      }),
    };
  }

  if (standing) {
    const newest = scope === null ? await newestAgentConversation(agentSlug, standing) : null;
    if (newest) {
      setSessionAgentSlug(newest.id, agentSlug);
      setAgentThreadId(agentSlug, scope, storedIdFor(newest.id));
      const thread = asThread(newest);
      rememberThread(thread);
      return { success: true, created: false, thread };
    }
    if (placeholder) {
      const known = localThreads.get(standing);
      return {
        success: true,
        created: false,
        thread: asThread({
          ...(known ?? { id: standing, title: `DM · ${agent.displayName}` }),
          projectId: conversationProjectId(standing),
        }),
      };
    }
  }

  const id = randomUUID();
  dmPlaceholderIds.add(id);
  setSessionAgentSlug(id, agentSlug);
  setAgentThreadId(agentSlug, scope, id);
  // A project thread works in its project. A new Home thread starts in no folder; the user picks
  // its Works in folder from the composer chip (ADR 0024 §7, spec open question 6).
  const projectId = scope;
  setConversationProjectId([id], projectId);
  const now = new Date().toISOString();
  const thread = asThread({
    id,
    title: `DM · ${agent.displayName}`,
    updatedAt: now,
    createdAt: now,
    source: 'boundary',
    projectId,
  });
  rememberThread(thread);
  return { success: true, created: true, thread };
}

/** Why a send failed when the gateway couldn't be reached or failed mid-turn (decision D3). */
function unreachableError(agentSlug: string, err: unknown): string {
  const reason = errorText(err);
  if (agentSlug === BUILTIN_ASSISTANT_SLUG) {
    return `Couldn't reach the assistant stack: ${reason}. Check that it is running, then retry.`;
  }
  const name = getStoredAgent(agentSlug)?.displayName ?? agentSlug;
  return `Couldn't reach ${name} in the assistant stack: ${reason}`;
}

/**
 * True only when Hermes answers that it has no such session; other failures don't count. The
 * agent's profile is passed, since Hermes finds an agent's sessions only in that profile's db.
 */
async function isMissingSession(sessionId: string, agentSlug: string): Promise<boolean> {
  if (localThreads.has(sessionId)) return false;
  try {
    await getHermesGatewaySession().resumeSession(sessionId, {
      historyBudget: DM_HISTORY_BUDGET,
      profile: resolveProfileForAgent(agentSlug),
      omitMessages: true,
    });
    return false;
  } catch (err) {
    return isSessionNotFound(err);
  }
}

function isSessionNotFound(err: unknown): boolean {
  return /not found/i.test(errorText(err));
}

/** A chat goes on in another session: moves its plans, its stored records and the chain its requests get. */
function moveChatRecords(fromId: string, toId: string): void {
  moveStepPlans(fromId, toId);
  moveSessionRecords(fromId, toId);
  moveSentChain(fromId, toId);
}

/** Carries what Boundary keeps about a session over to the runtime id it resumed as. */
function moveToResumedSession(fromId: string, toId: string, agentSlug: string): void {
  if (storedIdFor(fromId) !== storedIdFor(toId)) dropUnlistedChat(fromId);
  const prev = localThreads.get(fromId);
  if (prev) {
    localThreads.delete(fromId);
    rememberThread({ ...prev, id: toId, agentSlug });
  }
  setSessionAgentSlug(toId, getSessionAgentSlug(fromId) ?? agentSlug);
  moveChatRecords(fromId, toId);
  // A room keeps its stored id; the runtime id is linked so it still resolves.
  const room = resolveChannel(fromId);
  if (room) {
    setSessionChannelId(toId, room.id);
    const storedId = getHermesGatewaySession().storedSessionId(toId);
    if (storedId !== room.sessionId) moveChannelSession(room, storedId);
  }
  webuiOnlyThreadIds.delete(fromId);
}

/** A replaced chat's title, unless it never had a real one. */
function keptTitle(prev: HermesChatThreadSummary | undefined, messages: HermesChatMessage[]): string {
  return prev?.title && prev.title !== 'New chat' ? prev.title : titleFromMessages(messages);
}

/**
 * Start a session that takes over from `previousId` (a placeholder DM, or one Hermes never
 * stored): it inherits the agent, every per-session record and, when `previousId` was the DM,
 * the DM pointer. The caller has already dropped `previousId`'s thread entry.
 */
async function adoptNewSession(opts: {
  previousId: string;
  agentSlug: string;
  profile: string | null;
  voice: { context?: string | null };
  title: string;
}): Promise<string> {
  const { previousId, agentSlug, profile, voice, title } = opts;
  const sessionId = await getHermesGatewaySession().createSessionWithSeed({
    ...newSessionOpts(agentSlug, profile, previousId),
    ...voice,
  });
  setSessionAgentSlug(sessionId, agentSlug);
  moveChatRecords(previousId, sessionId);
  const kind = claimNewSession(agentSlug, sessionId, previousId);
  rememberThread({
    id: sessionId,
    title,
    updatedAt: new Date().toISOString(),
    source: 'boundary',
    agentSlug,
    kind,
  });
  return sessionId;
}

/**
 * The live session after a restart, which ends every session Hermes holds. Hermes stores a session
 * on its first prompt, so one that has had no turn can't be resumed and starts again.
 */
async function reviveSession(
  sessionId: string,
  agentSlug: string,
  profile: string | null,
  /** Session context lives on Hermes's live session, so a restart loses it (ADR 0056 §7). */
  voice: { context?: string | null } = {}
): Promise<string> {
  const gateway = getHermesGatewaySession();
  await gateway.ensureConnected();
  let revived: string;
  try {
    const resumed = await gateway.resumeSession(gateway.storedSessionId(sessionId), {
      ...resumeOptsFor(sessionId)[0],
      omitMessages: true,
      ...voice,
    });
    revived = resumed.sessionId;
  } catch (err) {
    if (resolveChannel(sessionId) || !isSessionNotFound(err)) throw err;
    // Not adoptNewSession: the revived session goes through moveToResumedSession below, as a
    // real resume does, which moves the records and keeps the chat's thread entry (title and
    // all) under the new id, and also relinks a room.
    revived = await gateway.createSessionWithSeed({ ...newSessionOpts(agentSlug, profile, sessionId), ...voice });
    const projectId = getSessionProjectId(sessionId);
    if (projectId !== undefined) setConversationProjectId([revived], projectId);
    claimNewSession(agentSlug, revived, sessionId);
  }
  if (revived !== sessionId) moveToResumedSession(sessionId, revived, agentSlug);
  return revived;
}

/** The agent's most recent conversation other than `except`. */
async function newestAgentConversation(
  agentSlug: string,
  except: string
): Promise<HermesChatThreadSummary | null> {
  const listed = await listAgentConversations(agentSlug).catch((): HermesChatThreadSummary[] => []);
  // The agent's threads in other scopes are never taken for its Home thread.
  const mine = listed.filter((t) => t.id !== except && !agentThreadOf(t.id));
  mine.sort(newestFirst);
  return mine[0] ?? null;
}

function finishChannelHistory(
  sessionId: string,
  messages: HermesChatMessage[],
  runtimeId?: string
): HermesChatMessage[] {
  const room = resolveChannel(sessionId) ?? resolveChannel(runtimeId);
  if (room && runtimeId) setSessionChannelId(runtimeId, room.id);
  const roomKey = room?.sessionId;
  const ids = distinctIds([roomKey, sessionId, runtimeId]);
  const seen = new Set<string>();
  const posts = ids.flatMap((id) => listChannelPosts(id)).filter((post) => {
    if (seen.has(post.id)) return false;
    seen.add(post.id);
    return true;
  });
  const merged = mergeChannelTranscript(posts, messages);
  const speakerKey =
    roomKey && getSessionSpeakers(roomKey).length > 0 ? roomKey : (runtimeId ?? sessionId);
  return annotateMessagesWithSpeakers(speakerKey, merged);
}

function annotateMessagesWithSpeakers(
  sessionId: string,
  messages: HermesChatMessage[]
): HermesChatMessage[] {
  const speakers = getSessionSpeakers(sessionId);
  if (speakers.length === 0) return messages;
  let assistantOrdinal = 0;
  return messages.map((m) => {
    if (m.role !== 'assistant') return m;
    const entry = speakers.find((s) => s.ordinal === assistantOrdinal);
    assistantOrdinal += 1;
    if (!entry) return m;
    return { ...m, agentSlug: entry.agentSlug };
  });
}

export async function getHermesChatHistory(
  sessionId: string
): Promise<HermesChatHistoryResult> {
  if (!sessionId) {
    return { success: true, messages: [] };
  }
  const read = await readHermesChatHistory(sessionId);
  const ids = [sessionId, read.sessionId];
  const result = {
    ...read,
    messages: withHeldSends(withFailedTurns(withReplyEndings(read.messages, ids), ids), ids),
  };
  const branch = getSessionBranch(result.sessionId ?? sessionId) ?? getSessionBranch(sessionId);
  return branch ? { ...result, branch } : result;
}

/**
 * The agent profile a chat's turns run in: a room's run in the default profile (null), an
 * agent's chat in that agent's.
 */
export function chatProfile(sessionId: string): string | null {
  const storedId = getHermesGatewaySession().storedSessionId(sessionId);
  if (resolveChannel(storedId) || resolveChannel(sessionId)) return null;
  return resolveProfileForAgent(getSessionAgentSlug(storedId) ?? getSessionAgentSlug(sessionId));
}

/**
 * Options for resuming a session: a DM's history budget, and the agent profile that stores it
 * (Hermes looks only in the shared db otherwise, so an agent's session would not be found).
 */
function resumeOptsFor(
  sessionId: string
): [] | [{ historyBudget?: number; profile?: string }] {
  const historyBudget = historyBudgetFor(sessionId);
  const profile = resolveProfileForAgent(getSessionAgentSlug(sessionId));
  if (!historyBudget && !profile) return [];
  return [{ ...(historyBudget ? { historyBudget } : {}), ...(profile ? { profile } : {}) }];
}

async function readHermesChatHistory(sessionId: string): Promise<HermesChatHistoryResult> {
  // A placeholder, or a chat whose only send failed, has no Hermes session until a send works.
  if (dmPlaceholderIds.has(sessionId) || getFailedChat(sessionId)?.local) {
    return { success: true, messages: [], sessionId };
  }
  try {
    const gateway = getHermesGatewaySession();
    // A room is read from its record's session, even if the renderer holds an older id. Hermes
    // resumes by stored id, which also follows a chat that moved to another session.
    const readId = resolveChannel(sessionId)?.sessionId ?? gateway.storedSessionId(sessionId);
    // `session.history`, read when the resume fails, knows only live ids.
    let runtimeId = resolveChannel(sessionId)?.sessionId ?? sessionId;
    let resumeFailure: Record<string, unknown> | null = null;
    // Which read served the transcript, for telling a full history from a summary-only one.
    const logRead = (source: 'resume' | 'history' | 'webui' | 'none', count: number) =>
      persistDebugLog('chat-history', 'history read', {
        sessionId,
        ...(readId !== sessionId ? { readId } : {}),
        source,
        messages: count,
        ...(resumeFailure ? { resumeFailure } : {}),
      });
    try {
      // DMs carry their budget on every resume, so DMs made before it existed get one too.
      const resumed = await gateway.resumeSession(readId, ...resumeOptsFor(readId));
      runtimeId = resumed.sessionId;
      if (resumed.messages.length > 0) {
        logRead('resume', resumed.messages.length);
        return {
          success: true,
          messages: finishChannelHistory(sessionId, resumed.messages, runtimeId),
          sessionId: runtimeId,
        };
      }
    } catch (err) {
      // Error code and name only: a gateway message can quote the session.
      resumeFailure = {
        ...(err instanceof Error ? { name: err.name } : {}),
        ...(typeof (err as { code?: unknown })?.code === 'number' ? { code: (err as { code: number }).code } : {}),
      };
      /* fall through to history */
    }

    try {
      const messages = await gateway.getSessionHistory(runtimeId);
      if (messages.length > 0) {
        logRead('history', messages.length);
        return {
          success: true,
          messages: finishChannelHistory(sessionId, messages, runtimeId),
          sessionId: runtimeId,
        };
      }
    } catch {
      /* fall through to WebUI */
    }

    const webuiMessages = await getWebuiSessionHistory(sessionId);
    if (webuiMessages.length > 0) {
      logRead('webui', webuiMessages.length);
      webuiOnlyThreadIds.add(sessionId);
      return {
        success: true,
        messages: finishChannelHistory(sessionId, webuiMessages),
        sessionId,
      };
    }

    logRead('none', 0);
    return {
      success: true,
      // The runtime id links to its room here too: the window reads and sends under it next.
      messages: finishChannelHistory(sessionId, [], runtimeId),
      sessionId: runtimeId,
    };
  } catch (err) {
    // Gateway and WebUI failures are caught above, so this is a bug in Boundary's own code.
    return {
      success: false,
      messages: [],
      error: errorText(err),
    };
  }
}

/** The tools Hermes offers a chat; see HermesGatewaySession.listChatTools. */
export async function listHermesChatTools(sessionId: string | null): Promise<HermesChatToolsResult> {
  try {
    return { success: true, tools: await getHermesGatewaySession().listChatTools(sessionId) };
  } catch (err) {
    return { success: false, tools: [], error: errorText(err) };
  }
}

export async function getHermesChatContextBreakdown(
  sessionId: string
): Promise<HermesChatBreakdownResult> {
  try {
    const gateway = getHermesGatewaySession();
    const breakdown = await gateway.getContextBreakdown(sessionId);
    return { success: true, breakdown };
  } catch (err) {
    return {
      success: false,
      error: errorText(err),
    };
  }
}

function lastUserText(payload: HermesChatStartPayload): string {
  return [...payload.messages].reverse().find((m) => m.role === 'user')?.content?.trim() ?? '';
}

/** The voice chip a failed send was kept with, found by the chat's id and the message text. */
function failedSendVoice(payload: HermesChatStartPayload, sessionId: string | undefined): string | null {
  const text = lastUserText(payload);
  if (!text) return null;
  for (const id of distinctIds([payload.sessionId, sessionId])) {
    const voiceId = getFailedTurnWritingVoice(id, text);
    if (voiceId) return voiceId;
  }
  return null;
}

/**
 * A send failed and Hermes holds nothing for it: keep the message and error in the app's local
 * store, so the chat stays listed and reopens as it looked. Returns the chat's id, a new local
 * one when no session was ever made. Rooms keep their own posts, and a Continue has no message.
 */
async function keepFailedSend(
  payload: HermesChatStartPayload,
  sessionId: string | undefined,
  noReply: HermesNoReply,
  errorCode?: HermesChatStartErrorCode
): Promise<string | undefined> {
  const text = lastUserText(payload);
  if (!text || payload.continue || resolveChannel(sessionId ?? payload.sessionId)) return sessionId;
  // A deleted agent's chats are gone; a kept send would list one again.
  if (agentDeleted(payload.agentSlug?.trim() || (sessionId && getSessionAgentSlug(sessionId)) || BUILTIN_ASSISTANT_SLUG)) {
    return sessionId;
  }
  try {
    const failure = { noReply, ...(errorCode ? { errorCode } : {}) };
    const retrying = Boolean(payload.retry || payload.rewind);
    // A held send's message is about to be in two places: from here a crash must not send it.
    if (payload.requestId) markSubmitting(payload.requestId);
    // Only once the message is written elsewhere, so it is never in neither place.
    const written = (): void => {
      if (payload.requestId) dropHeldSend(payload.requestId);
    };
    if (retrying && sessionId && replaceFailedTurn(sessionId, text, failure)) {
      written();
      broadcastSessionsChanged();
      return sessionId;
    }
    if (payload.rewind) {
      // Retry or Edit of a turn Hermes holds: the row stays, and carries the error.
      if (sessionId && payload.rewind.rowId != null) {
        setNoReply(storedIdFor(sessionId), payload.rewind.rowId, noReply);
      }
      written();
      return sessionId;
    }
    const id = sessionId ?? randomUUID();
    const agentSlug =
      payload.agentSlug?.trim() ||
      (sessionId ? getSessionAgentSlug(sessionId) : null) ||
      BUILTIN_ASSISTANT_SLUG;
    if (!sessionId) {
      setSessionAgentSlug(id, agentSlug);
      setConversationProjectId(
        [id],
        payload.projectId === undefined ? getActiveHermesProjectId() : payload.projectId
      );
      if (payload.inference) await setSessionInferenceOverride({ sessionId: id, ...payload.inference });
    }
    const known = localThreads.get(id)?.title;
    const writingVoiceId = payload.writingVoiceId ?? (retrying ? failedSendVoice(payload, sessionId) : null);
    addFailedTurn(
      id,
      {
        title: known && known !== 'New chat' ? known : titleFromMessages(payload.messages),
        agentSlug,
        ...(!sessionId || dmPlaceholderIds.has(id) ? { local: true as const } : {}),
      },
      {
        text,
        ...failure,
        at: new Date().toISOString(),
        ...(writingVoiceId ? { writingVoiceId } : {}),
      }
    );
    written();
    broadcastSessionsChanged();
    return id;
  } catch {
    // A store write failed: the send's own error still reaches the screen.
    return sessionId;
  }
}

/** Removes a chat that exists only as Boundary's record of a failed send. */
export function deleteHermesFailedChat(sessionId: string): IpcResult {
  discardHeldSendsOfChat(sessionId);
  deleteStepPlans([sessionId]);
  deleteFailedChat(sessionId);
  localThreads.delete(sessionId);
  broadcastSessionsChanged();
  return { success: true };
}

/** Starts a turn; a send that fails before it starts is kept (`keepFailedSend`). */
export async function startHermesChatStream(
  sender: EventContents,
  payload: HermesChatStartPayload
): Promise<HermesChatStartResult> {
  // A message from the person: the agent may start Boundary's Chrome again if they quit it.
  allowBoundaryBrowserRelaunch();
  const requestId = payload.requestId ?? randomUUID();
  const held = adoptHeldForRetry(payload, requestId);
  const sent = held ? { ...held.payload, sessionId: payload.sessionId } : { ...payload, requestId };
  const result = await startChatTurn(sender, sent, { held: held ?? undefined });
  const stored = getHeldSend(requestId);
  if (result.success || (!stored && result.errorCode?.startsWith('rewind-'))) return withStoredId(result);
  const noReply: HermesNoReply = { reason: 'unreachable', ...(result.error ? { error: result.error } : {}) };
  if (stored) {
    await keepHeldUnsent(requestId, noReply, { sessionId: result.sessionId, errorCode: result.errorCode });
    return withStoredId(result);
  }
  const sessionId = await keepFailedSend(sent, result.sessionId, noReply, result.errorCode);
  return withStoredId({ ...result, sessionId });
}

setHeldSendRunner({
  // The chat may have a new session since the send was stored.
  start: (sender, held) => startChatTurn(sender, { ...held.payload, sessionId: held.storedSessionId }, { held }),
  keepFailed: keepFailedSend,
  forgetChat: (storedSessionId) => {
    for (const map of [unlistedNewChats, localThreads]) {
      for (const id of [...map.keys()]) if (storedIdFor(id) === storedSessionId) map.delete(id);
    }
  },
});

setInferenceRouterGateListener(({ sessionKey, waiting }) => {
  if (sessionKey) noteTurnGateWait(sessionKey, waiting, routerKeyFor);
});

/** The screen opens a chat under its runtime id and finds its row by the stored id. */
function withStoredId(result: HermesChatStartResult): HermesChatStartResult {
  return result.sessionId
    ? { ...result, storedSessionId: storedIdFor(result.sessionId) }
    : result;
}

/**
 * After a send's turn task, whatever its outcome: give up its place in line, stop listing it,
 * end its inference window and note what served it, then record the reply's writing voices.
 */
function finishTurn(turn: {
  requestId: string;
  chatTurn: ChatTurn;
  place: TurnPlace;
  /** Stopped or refused after waiting in line, so no turn ran. */
  unrun: boolean;
  endWindowUnrun: () => void;
  sessionId: string | undefined;
  windowSessionId: string | null;
  sentAt: number;
  turnStartedAt: number;
  replied: boolean;
  writingVoiceName: string | undefined;
  /** The chip's voice when it was sent as this message's context. */
  chipVoiceId: string | null;
  roomVoiceNotes: { startedAt: number; names: Array<string | null> } | null;
}): void {
  const { requestId, chatTurn, place, sessionId, windowSessionId, sentAt, turnStartedAt, replied } = turn;
  place.leave();
  endRunningTurn(requestId, chatTurn);
  if (turn.unrun) {
    // No turn ran, so its window ends at its start, as a refused send's does.
    turn.endWindowUnrun();
    return;
  }
  if (sessionId) noteFallbackServed(sessionId, turnStartedAt, replied, windowSessionId ? sentAt : null);
  if (sessionId) {
    const ids = chatTurn.sessionIds;
    // What left the chat (boundary zones decision 10); its own refresh, since the local check waits.
    void noteWordsCrossing(sessionId, turnStartedAt)
      .then((added) => {
        if (added) broadcastInferenceNoted(ids);
      })
      .catch((): void => undefined);
  }
  if (windowSessionId) {
    const ids = distinctIds([sessionId, windowSessionId]);
    noteTurnEnded(ids, sentAt, chatTurn.endedAt ?? Date.now());
  }
  // After the record is written and the window ended, so a refresh it prompts finds both.
  if (sessionId) broadcastInferenceNoted(chatTurn.sessionIds);
  // After the turn has ended, so a voiced reply never holds up the next send.
  if (sessionId && replied && turn.writingVoiceName) {
    void recordReplyWritingVoice(sessionId, turn.writingVoiceName, turnStartedAt, turn.chipVoiceId).catch(
      (): boolean => false
    );
  }
  const roomVoiceNotes = turn.roomVoiceNotes;
  if (sessionId && roomVoiceNotes?.names.some(Boolean)) {
    void recordRoomReplyWritingVoices(sessionId, roomVoiceNotes.startedAt, roomVoiceNotes.names).catch(
      (): number => 0
    );
  }
}

/** The chat's session and writing voice once a send has reached main. */
type ResolvedSend =
  | {
      ok: true;
      sessionId: string;
      sessionVoice: Awaited<ReturnType<typeof resolveSessionWritingVoice>> | null;
      voice: { context?: string };
    }
  /** `sessionId` is the id the chat had reached when resolving failed. */
  | { ok: false; sessionId: string | undefined; error: unknown };

/**
 * Find or make the session a send runs in: a new chat's first session, a placeholder DM's
 * real one, or the resumed session (a room's repaired session, a WebUI-only chat seeded into
 * a new one, a DM or failed chat Hermes never stored replaced by a new one). Also resolves
 * the session's writing voice, which a new or seeded session is created with.
 */
async function resolveSendSession(ctx: {
  payload: HermesChatStartPayload;
  agentSlug: string;
  profile: string | null;
  channel: ChannelRecord | null;
  /** A send that waited: the screen still holds the id it sent under. */
  held: boolean;
}): Promise<ResolvedSend> {
  const { payload, agentSlug, profile, channel } = ctx;
  let sessionId = payload.sessionId;
  try {
    const gateway = getHermesGatewaySession();
    // The agent's writing voices as session context (ADR 0056 §7). Rooms share one session
    // across agents, so they get none here; null clears what an earlier send set.
    // A chat's kept voice replaces the agent's (§6); a new chat brings it in the payload.
    // Kept voices live under the stored id, which outlasts a stack restart; one still under
    // a runtime id moves there first.
    let keptVoiceId: string | null = null;
    if (!channel && sessionId) {
      const storedId = gateway.storedSessionId(sessionId);
      moveSessionWritingVoice(sessionId, storedId);
      keptVoiceId = getSessionWritingVoice(storedId);
    } else if (!channel) {
      keptVoiceId = payload.keptWritingVoiceId ?? null;
    }
    const sessionVoice = channel ? null : await resolveSessionWritingVoice(agentSlug, { keptVoiceId });
    const voice = sessionVoice ? { context: sessionVoice.text } : {};

    if (!sessionId) {
      sessionId = await gateway.createSessionWithSeed({ ...newSessionOpts(agentSlug, profile), ...voice });
      setSessionAgentSlug(sessionId, agentSlug);
      if (keptVoiceId) await setChatWritingVoice(gateway.storedSessionId(sessionId), keptVoiceId);
      // An empty composer's first send: the chat starts in the project it was sent from.
      setConversationProjectId(
        [sessionId],
        payload.projectId === undefined ? getActiveHermesProjectId() : payload.projectId
      );
      if (payload.inference) {
        await setSessionInferenceOverride({ sessionId, ...payload.inference });
      }
      rememberThread({
        id: sessionId,
        title: titleFromMessages(payload.messages),
        updatedAt: new Date().toISOString(),
        source: 'boundary',
        agentSlug,
        kind: claimNewSession(agentSlug, sessionId),
      });
    } else if (dmPlaceholderIds.has(sessionId)) {
      const previousId = sessionId;
      const title = keptTitle(localThreads.get(previousId), payload.messages);
      dmPlaceholderIds.delete(previousId);
      localThreads.delete(previousId);
      sessionId = await adoptNewSession({ previousId, agentSlug, profile, voice, title });
    } else {
      // Resume cold / WebUI-origin sessions before the first in-app turn.
      let resumedOk = false;
      let resumeError: unknown = null;
      try {
        // Hermes resumes by stored id and answers "not found" for a runtime id, even a live one.
        // The send needs only the live session, not the transcript resume would return.
        const resumeOpts = { ...resumeOptsFor(sessionId)[0], omitMessages: true };
        const storedId = gateway.storedSessionId(sessionId);
        const resumed = await gateway.resumeSession(storedId, { ...resumeOpts, ...voice }).catch((err: unknown) => {
          // 4080: the stack refused the context. A voice must never stop a send.
          if ((err as { code?: unknown })?.code !== CONTEXT_INVALID || !('context' in voice)) throw err;
          persistDebugLog('writing-voices', 'context refused', { agentSlug });
          return gateway.resumeSession(storedId, resumeOpts);
        });
        resumedOk = true;
        if (resumed.sessionId !== sessionId) {
          moveToResumedSession(sessionId, resumed.sessionId, agentSlug);
          sessionId = resumed.sessionId;
        }
      } catch (err) {
        /* session may already be live, or WebUI-only */
        resumeError = err;
        const room = resolveChannel(sessionId);
        // A renderer may still hold a room's old id; its record may already be repaired.
        if (room && room.sessionId !== sessionId) {
          try {
            const resumed = await gateway.resumeSession(room.sessionId, { omitMessages: true });
            setSessionChannelId(resumed.sessionId, room.id);
            sessionId = resumed.sessionId;
            resumedOk = true;
          } catch {
            /* fall through */
          }
        }
        if (!resumedOk && room && /not found/i.test(errorText(err))) {
          const runtimeId = await gateway.createSessionWithSeed({
            title: `#${room.slug}`,
            profile: null,
          });
          setSessionChannelId(runtimeId, room.id);
          moveChannelSession(room, gateway.storedSessionId(runtimeId));
          moveSentChain(sessionId, runtimeId);
          sessionId = runtimeId;
          resumedOk = true;
        }
      }

      if (!resumedOk) {
        const prior = await getWebuiSessionHistory(sessionId);
        const isWebuiOnly =
          webuiOnlyThreadIds.has(sessionId) || prior.length > 0;
        if (isWebuiOnly) {
          // Seed a new gateway session from WebUI transcript.
          // Current user turn is submitted via prompt.submit — omit it from seed.
          const title = keptTitle(localThreads.get(sessionId), payload.messages);
          const newId = await gateway.createSessionWithSeed({
            title,
            messages: prior,
            profile,
            ...voice,
          });
          webuiOnlyThreadIds.delete(sessionId);
          localThreads.delete(sessionId);
          setSessionAgentSlug(newId, agentSlug);
          moveChatRecords(sessionId, newId);
          sessionId = newId;
          rememberThread({
            id: sessionId,
            title,
            updatedAt: new Date().toISOString(),
            source: 'boundary',
            agentSlug,
            kind: conversationKindFor(sessionId, agentSlug),
          });
        } else if (
          (agentSlug !== BUILTIN_ASSISTANT_SLUG || getFailedChat(sessionId) || hasHeldSend(sessionId)) &&
          !resolveChannel(sessionId) &&
          isSessionNotFound(resumeError)
        ) {
          // Hermes has no such session (an empty DM or failed chat it never stored): start a new
          // one in the agent's profile instead of sending into nothing. It takes over as the DM.
          const previousId = sessionId;
          const title = keptTitle(localThreads.get(previousId), payload.messages);
          localThreads.delete(previousId);
          dropUnlistedChat(previousId);
          sessionId = await adoptNewSession({ previousId, agentSlug, profile, voice, title });
          if (ctx.held) gateway.replaceSession(previousId, sessionId);
        } else if (!localThreads.has(sessionId)) {
          // A chat the list already knows keeps its stored agent.
          setSessionAgentSlug(sessionId, agentSlug);
        }
      }
    }

    return { ok: true, sessionId, sessionVoice, voice };
  } catch (error) {
    return { ok: false, sessionId, error };
  }
}

/** How a plan step's turn ended. */
export type StepTurnEnd =
  | { end: 'finished'; text: string }
  | { end: 'failed'; error: string }
  | { end: 'stopped' }
  /** Hermes or the connection went away, or went quiet: only the chat can say how it ended. */
  | { end: 'unknown' };

/** What a plan step is told about its turn. */
interface StepTurn {
  onSubmitted(): Promise<void>;
  onHeld(held: boolean): void;
  ended(end: StepTurnEnd): void;
  /** The prompt is on its way, so Hermes may have it even when the send fails. */
  submitting: boolean;
  /** Set once the background task will call `ended`; else the start's result is the outcome. */
  inTask: boolean;
}

const STEP_NO_REPLY = 'The model sent no reply.';
const STEP_TURN_FAILED = 'The reply failed.';

/** A turn that errored or was cut off is not a finished step, whatever it streamed. */
function stepEndOf(turn: Awaited<ReturnType<typeof runJsonRpcTurn>>, signal: AbortSignal): StepTurnEnd {
  const { finishReason, complete } = turn;
  if (signal.aborted || finishReason === 'cancel' || complete?.status === 'interrupted') return { end: 'stopped' };
  if (finishReason === 'timeout') return { end: 'unknown' };
  if (complete?.status === 'error') {
    const error = [complete.error, complete.failure_reason].find(
      (e): e is string => typeof e === 'string' && e.trim().length > 0
    );
    return { end: 'failed', error: error ?? STEP_TURN_FAILED };
  }
  const final = typeof complete?.text === 'string' ? complete.text : '';
  const text = final.trim() ? final : turn.assistantText;
  // A turn can end on its tool calls (`finish_step` last) with nothing to say.
  if (!text.trim() && turn.toolCalls === 0) return { end: 'failed', error: STEP_NO_REPLY };
  return { end: 'finished', text };
}

class ModelMovedError extends Error {
  constructor() {
    super('The model changed while your message was being sent, so it wasn’t sent. Send it again.');
  }
}

/** What a send holds from the moment it reaches main. */
interface OpenedSend {
  requestId: string;
  /** When it reached main: it bounds the pool turn before it, even if it never gets a reply. */
  sentAt: number;
  chatTurn: ChatTurn;
  place: TurnPlace;
  /** The stored send this one resumes. */
  held?: HeldSend;
  /** The plan step it is for. */
  step?: StepTurn;
  /** Its background task runs, which gives up the place when it ends. */
  handedOver: boolean;
}

/** Takes the send's place in line before anything is looked up, and starts its turn. */
async function startChatTurn(
  sender: EventContents,
  payload: HermesChatStartPayload,
  { held, step }: Pick<OpenedSend, 'held' | 'step'> = {}
): Promise<HermesChatStartResult> {
  const requestId = payload.requestId ?? randomUUID();
  const sentAt = Date.now();
  // Held from now, so Stop finds it while the chat is still being resolved.
  const chatTurn = openTurn(requestId, [payload.sessionId]);
  const sessionIds = payload.sessionId ? distinctIds([payload.sessionId, ...chatIdsFor(payload.sessionId)]) : [];
  // A resumed send keeps its place: ahead of anything sent since.
  const place = joinTurnLine({
    requestId,
    sessionIds,
    sentAt: held?.sentAt ?? sentAt,
    signal: chatTurn.signal,
    ...(step ? { alone: true } : {}),
  });
  const send: OpenedSend = { requestId, sentAt, chatTurn, place, held, step, handedOver: false };
  try {
    return await runChatTurn(sender, payload, send);
  } finally {
    if (!send.handedOver) place.leave();
  }
}

/**
 * Resolves the session and checks its model, returns with the session, then streams in the
 * background. A turn that has to wait in line returns too, and waits there.
 */
async function runChatTurn(
  sender: EventContents,
  payload: HermesChatStartPayload,
  opened: OpenedSend
): Promise<HermesChatStartResult> {
  const { requestId, sentAt, chatTurn, place, held, step } = opened;
  const toolsEnabled = payload.toolsEnabled !== false;
  const { controller } = chatTurn;

  // Continue sends Boundary's hidden instruction rather than the user's last turn.
  const continuing = payload.continue === true;
  const userText = continuing ? CONTINUE_PROMPT : lastUserText(payload);
  if (!userText) {
    endRunningTurn(requestId, chatTurn);
    return { success: false, requestId, error: 'Empty message' };
  }
  if (continuing && (!payload.sessionId || resolveChannel(payload.sessionId))) {
    endRunningTurn(requestId, chatTurn);
    return { success: false, requestId, error: CONTINUE_UNSUPPORTED_MESSAGE };
  }

  let sessionId = payload.sessionId;
  // An agent's chat stays that agent's: a window that has lost the chat's row sends the built-in one.
  const recordedSlug = sessionId ? getSessionAgentSlug(sessionId) : null;
  const agentSlug =
    (recordedSlug !== BUILTIN_ASSISTANT_SLUG && recordedSlug) ||
    payload.agentSlug?.trim() ||
    BUILTIN_ASSISTANT_SLUG;
  const profile = resolveProfileForAgent(agentSlug);
  // Read before the send gives the chat a session: a Cancel then takes the whole chat.
  // Only for the built-in agent: an agent's thread stays whether or not it has messages.
  const newChat =
    agentSlug === BUILTIN_ASSISTANT_SLUG &&
    (!sessionId || [...unlistedNewChats.keys()].some((id) => storedIdFor(id) === storedIdFor(sessionId!)));
  const channelEarly = resolveChannel(sessionId);
  // In a project's channel, only members in the project can be woken (quiet start decision 8).
  const channelMembers = channelEarly ? mentionableChannelMembers(channelEarly, listStoredAgents()) : [];
  const wakeSlugs = channelEarly ? parseMemberMentions(userText, channelMembers) : [];

  // Refused while the agent is being deleted and after; asked again once the chat is resolved.
  const refuseAgent = (): HermesChatStartResult | null => {
    if (channelEarly) return null;
    const deleting = agentHeld(agentSlug);
    if (!deleting && !agentDeleted(agentSlug)) return null;
    const error = deleting ? 'This agent is being deleted.' : 'This agent was deleted.';
    return { success: false, requestId, sessionId, error };
  };
  const refusedEarly = refuseAgent();
  if (refusedEarly) {
    endRunningTurn(requestId, chatTurn);
    return refusedEarly;
  }

  // A room post that wakes nobody runs no turn.
  if (channelEarly && sessionId && wakeSlugs.length === 0) {
    const id = getHeldSend(requestId)?.postId ?? requestId;
    appendChannelPost(channelEarly.sessionId, { id, content: userText, delivery: 'posted' });
    touchChannelUpdatedAt(channelEarly);
    setSessionLastSentAt(channelEarly.sessionId, new Date(sentAt).toISOString());
    logPostWithoutTurn(requestId, sessionId);
    dropHeldSend(requestId);
    endRunningTurn(requestId, chatTurn);
    return {
      success: true,
      requestId,
      sessionId,
      posted: true,
    };
  }

  // The id the turn's window was opened under, once it is.
  let windowSessionId: string | null = null;
  // A send that returns before its turn runs ends its window at its start, then tells the chip.
  const endWindowUnrun = (): void => {
    if (!windowSessionId) return;
    const ids = distinctIds([payload.sessionId, sessionId, windowSessionId]);
    noteTurnEnded(ids, sentAt, sentAt);
    broadcastInferenceNoted(ids);
  };
  // The gateway can't be reached, or the chat's session couldn't be resolved: no turn runs.
  const unreachable = (err: unknown): HermesChatStartResult => ({
    success: false,
    requestId,
    sessionId,
    errorCode: 'gateway-unreachable',
    error: channelEarly
      ? 'Channel wake needs the local assistant stack.'
      : unreachableError(agentSlug, err),
  });
  const failSend = (err: unknown): HermesChatStartResult => {
    endRunningTurn(requestId, chatTurn);
    endWindowUnrun();
    return unreachable(err);
  };

  try {
    const gateway = getHermesGatewaySession();
    await gateway.ensureConnected();
    let hermesSeen = hermesReplacements();
    const resolvedSend = await resolveSendSession({
      payload,
      agentSlug,
      profile,
      channel: channelEarly,
      held: Boolean(held),
    });
    if (resolvedSend.ok === false) {
      sessionId = resolvedSend.sessionId;
      return failSend(resolvedSend.error);
    }
    sessionId = resolvedSend.sessionId;
    const { sessionVoice, voice } = resolvedSend;
    place.chat(distinctIds([payload.sessionId, ...chatIdsFor(sessionId)]));

    // The room was found from the id the renderer sent, before any resume swapped it.
    const channel = resolveChannel(sessionId) ?? channelEarly;
    const isChannel = Boolean(channel);

    let truncate: { rowId: number; confirmEmpty: boolean } | undefined;
    const planTruncate = async (): Promise<HermesChatStartResult | null> => {
      if (!payload.rewind) return null;
      const plan = channel
        ? ({
            kind: 'refuse',
            code: 'rewind-unsupported',
            error: 'Edit and Retry are not available in channels yet.',
          } as const)
        : await planRewindForSession(sessionId!, payload.rewind);
      if (plan.kind === 'refuse') return { success: false, requestId, sessionId, errorCode: plan.code, error: plan.error };
      truncate = plan.kind === 'truncate' ? { rowId: plan.rowId, confirmEmpty: plan.confirmEmpty } : undefined;
      return null;
    };
    const rewindRefused = await planTruncate();
    if (rewindRefused) {
      endRunningTurn(requestId, chatTurn);
      return rewindRefused;
    }
    if (sessionId) {
      windowSessionId = sessionId;
      noteTurnStarted(sessionId, sentAt);
    }
    const projectAtSend = held ? (held.projectId ?? null) : conversationProjectId(sessionId);
    const privateAtSend = held ? Boolean(held.private) : sessionPrivacyLocked(sessionId);
    let restarted = false;
    const checkModel = async (): Promise<'ready' | 'wait' | HermesChatStartResult> => {
      const gate = await gateResolvedInference(sender, requestId, sessionId, place);
      restarted ||= gate.restarted;
      return gate.answer;
    };
    // The turn counts as running from here, so no other model is applied before it ends.
    const openSession = async (): Promise<void> => {
      // A restart ends every live session: this send's own, or one while it waited.
      if (restarted || hermesReplacements() !== hermesSeen) {
        hermesSeen = hermesReplacements();
        restarted = false;
        sessionId = await reviveSession(sessionId!, agentSlug, profile, voice);
      }
      // A turn runs in its own project's folder.
      await applyConversationFolder(sessionId, [payload.sessionId, channel?.sessionId]);
      chatTurn.sessionIds = distinctIds([payload.sessionId, ...chatIdsFor(sessionId!)]);
      place.chat(chatTurn.sessionIds);
    };
    /** Why the turn may not start though its model answers: what changed while it waited. */
    const refuseChanged = (): HermesChatStartResult | null => {
      const agent = refuseAgent();
      if (agent) return agent;
      const refuse = (error: string): HermesChatStartResult => ({ success: false, requestId, sessionId, error });
      if (projectAtSend && !getStoredHermesProject(projectAtSend)) {
        return refuse('This chat’s project was removed while your message waited, so it wasn’t sent.');
      }
      if (privateAtSend && !sessionPrivacyLocked(sessionId)) {
        return refuse('This chat was private when you sent your message and isn’t now, so it wasn’t sent.');
      }
      return null;
    };

    // A resumed send has waited already, so what changed since it was sent is checked first.
    const answer = (held ? refuseChanged() : null) ?? (await checkModel());
    if (typeof answer === 'object') {
      endRunningTurn(requestId, chatTurn);
      endWindowUnrun();
      return answer;
    }
    // Stop can land during the restart above, which runs before the turn exists.
    if (controller.signal.aborted) {
      endRunningTurn(requestId, chatTurn);
      endWindowUnrun();
      sendPhase(sender, { requestId, sessionId, phase: 'done' });
      send(sender, 'hermes-chat:end', { requestId, sessionId, finishReason: 'cancel' });
      return { success: true, requestId, sessionId };
    }
    const waits = answer === 'wait';
    // Stored before the window can hear it is held, and before this send answers. A plan step isn't:
    // its run sends it again after a quit, so a stored copy would send it twice.
    if (waits && !held && !step) {
      storeHeldSend({
        requestId,
        sessionId: sessionId!,
        agentSlug,
        payload,
        sentAt,
        ...(isChannel ? { room: true as const } : {}),
        ...(newChat && !isChannel ? { newChat: true as const } : {}),
        ...(privateAtSend ? { private: true as const } : {}),
        ...(projectAtSend ? { projectId: projectAtSend } : {}),
      });
    }
    if (waits) chatTurn.sessionIds = distinctIds([payload.sessionId, ...chatIdsFor(sessionId)]);
    else await openSession();
    let turnStartedAt = Date.now();
    let replied = false;
    let roomVoiceNotes: { startedAt: number; names: Array<string | null> } | null = null;
    // A voice chip covers this message's whole reply as turn context (§6–§7); rooms are phase 5.
    // Retry and Edit cut back to a message and keep the chip it was sent with.
    // A failed send Hermes never held keeps its chip on Boundary's record of it.
    const readVoice = async () => {
      // Retry (or a rewind main sends as a plain send) of a send Hermes never received.
      const retryingFailedSend = !truncate && Boolean(payload.retry || payload.rewind);
      const chipVoiceId =
        payload.writingVoiceId ??
        (truncate && sessionId
          ? getPromptWritingVoice(gateway.storedSessionId(sessionId), truncate.rowId)
          : retryingFailedSend
            ? failedSendVoice(payload, sessionId)
            : null);
      const message = !isChannel && !continuing && chipVoiceId ? await writingVoiceTurnContext(chipVoiceId) : null;
      return {
        chipVoiceId,
        message,
        name: message?.voiceName ?? sessionVoice?.voiceName ?? undefined,
        log: message?.log ?? sessionVoice?.log ?? null,
      };
    };
    let turnVoice = await readVoice();
    const writingVoiceName = turnVoice.name;
    const refusedSince = refuseAgent();
    if (refusedSince) {
      endRunningTurn(requestId, chatTurn);
      endWindowUnrun();
      return refusedSince;
    }
    const listTurn = (admission?: 'held' | 'running'): void =>
      beginRunningTurn(requestId, chatTurn.sessionIds, isChannel ? null : agentSlug, admission, Boolean(held?.postId || step));
    listTurn(waits ? 'held' : undefined);
    setSessionLastSentAt(storedIdFor(sessionId), new Date(held?.sentAt ?? sentAt).toISOString());
    const returnedId = sessionId;
    let unrun = false;
    let stepEnd: StepTurnEnd | null = null;
    if (step) step.inTask = true;

    /** Waits its turn and brings its session up to date. Null when it was stopped meanwhile. */
    const startAfterWait = async (): Promise<'ready' | HermesChatStartResult | null> => {
      let toldHeld = false;
      const ready = await checkInTurn(
        place,
        async () => {
          const model = refuseChanged() ?? (await checkModel());
          return model === 'ready' ? { refused: refuseChanged() } : model === 'wait' ? 'wait' : { refused: model };
        },
        (held) => {
          noteTurnHeld(requestId, held);
          sendPhase(sender, { requestId, sessionId, phase: 'held', held });
          if (!toldHeld) step?.onHeld(true);
          toldHeld = true;
        }
      ).finally(() => {
        if (toldHeld) step?.onHeld(false);
      });
      if (!ready || controller.signal.aborted) return null;
      if (ready.refused) return ready.refused;
      await openSession();
      if (storedIdFor(sessionId!) !== storedIdFor(returnedId)) gateway.replaceSession(returnedId, sessionId!);
      // Its chat may have grown while it waited.
      const refused = await planTruncate();
      if (refused) return refused;
      turnVoice = await readVoice();
      if (controller.signal.aborted) return null;
      turnStartedAt = Date.now();
      listTurn('running');
      return 'ready';
    };

    // An apply that couldn't wait ran while this turn was being set up. The model may be another
    // one now, for a private chat too, so nothing is sent.
    const failIfModelMoved = (): void => {
      if (!place.checkStands()) throw new ModelMovedError();
    };

    /** Keeps this send's message as an unsent one, wherever it is held now. */
    const keep = async (noReply: HermesNoReply, errorCode?: HermesChatStartErrorCode): Promise<void> => {
      // A plan step's text is its run's to send again.
      if (step) return;
      if (getHeldSend(requestId)) await keepHeldUnsent(requestId, noReply, { sessionId, errorCode });
      else await keepFailedSend(payload, sessionId, noReply, errorCode);
    };
    // A stored send is marked before its prompt goes, and dropped once Hermes has it.
    const submitHooks = {
      beforeSubmit: (): void => {
        failIfModelMoved();
        markSubmitting(requestId);
        if (step) step.submitting = true;
      },
      onAccepted: async (): Promise<void> => {
        dropHeldSend(requestId);
        await step?.onSubmitted();
      },
    };

    /** Nothing reached Hermes. The message stays as an unsent one, with Retry and Edit. */
    const keepUnsent = async (refused: HermesChatStartResult | null): Promise<void> => {
      // Cancelled or deleted, so there is nothing to keep; quitting, so it stays stored.
      const left = controller.signal.reason === 'discarded' || controller.signal.reason === 'quit';
      const noReply: HermesNoReply = !refused
        ? { reason: 'withdrawn' }
        : { reason: 'unreachable', ...(refused.error ? { error: refused.error } : {}) };
      if (!left && getHeldSend(requestId)) {
        await keep(noReply, refused?.errorCode);
      } else if (!left && isChannel && channel) {
        appendChannelPost(resolveChannel(sessionId)?.sessionId ?? channel.sessionId, {
          content: userText,
          delivery: 'posted',
        });
      } else if (!left && !refused?.errorCode?.startsWith('rewind-')) {
        await keep(noReply, refused?.errorCode);
      }
      if (refused) {
        const { error = 'Your message wasn’t sent.', errorCode, sharedUnavailable, provider } = refused;
        send(sender, 'hermes-chat:error', {
          requestId,
          error,
          ...(errorCode ? { errorCode } : {}),
          ...(sharedUnavailable ? { sharedUnavailable } : {}),
          ...(provider ? { provider } : {}),
        });
        return;
      }
      sendPhase(sender, { requestId, sessionId, phase: 'done' });
      send(sender, 'hermes-chat:end', { requestId, sessionId, finishReason: 'cancel' });
    };

    void (async () => {
      try {
        if (waits) {
          const started = await startAfterWait().catch(unreachable);
          if (started !== 'ready') {
            unrun = true;
            // Those behind it needn't wait for its message to be stored.
            place.leave();
            const refused = controller.signal.aborted ? null : started;
            stepEnd = refused ? { end: 'failed', error: refused.error ?? STEP_TURN_FAILED } : { end: 'stopped' };
            await keepUnsent(refused);
            return;
          }
        }
        if (isChannel && channel) {
          const roomKey = resolveChannel(sessionId)?.sessionId ?? channel.sessionId;
          // A resumed message its channel already shows isn't posted again.
          const stored = getHeldSend(requestId);
          const id = stored?.postId ?? requestId;
          // Before the post, so a Retry that takes the record over keeps the post's id.
          if (stored) keepHeldSend({ ...stored, postId: id });
          const wakePost = appendChannelPost(roomKey, { id, content: userText, delivery: 'woke' });
          const speakerStart = getSessionSpeakers(roomKey).length;
          // A room's kept voice lives under its stored id (ADR 0056 §6).
          moveSessionWritingVoice(getHermesGatewaySession().storedSessionId(sessionId!), roomKey);
          const wakeStartedAt = Date.now();
          const voiceNames = await runChannelWakeTurns(
            sender,
            requestId,
            sessionId!,
            userText,
            controller.signal,
            toolsEnabled,
            // Chain wakes and the room header leave out members outside the channel's project.
            mentionableChannelMembers(channel, listStoredAgents()).map((a) => a.slug),
            wakeSlugs,
            roomKey,
            channel.slug,
            {
              chipVoiceId: continuing ? null : (payload.writingVoiceId ?? null),
              keptVoiceId: getSessionWritingVoice(roomKey),
            },
            submitHooks
          );
          roomVoiceNotes = { startedAt: wakeStartedAt, names: voiceNames };
          setChannelPostAssistantCount(
            roomKey,
            wakePost.id,
            Math.max(0, getSessionSpeakers(roomKey).length - speakerStart)
          );
          touchChannelUpdatedAt(channel);
          return;
        }

        const turn = await runJsonRpcTurn(
          sender,
          requestId,
          sessionId!,
          userText,
          controller.signal,
          toolsEnabled,
          {
            profile,
            agentSlug,
            emitEnd: true,
            chatTurn: true,
            truncate,
            ...(continuing ? { displayKind: 'hidden' as const } : {}),
            ...(payload.queued === true && !continuing && !truncate ? { queued: true } : {}),
            ...(turnVoice.message ? { context: turnVoice.message.text } : {}),
            ...submitHooks,
            log: {
              kind: conversationKindFor(sessionId!, agentSlug),
              trigger: 'sent',
              agent: agentSlug,
              profile,
              continued: continuing,
              rewind: Boolean(truncate),
              ...(payload.via ? { via: payload.via } : {}),
              ...(turnVoice.log ? { voice: turnVoice.log } : {}),
            },
          }
        );
        replied = !turn.noReply;
        if (step) stepEnd = stepEndOf(turn, controller.signal);
        // Stop and Send now are noted once Hermes confirms the stop (settleInterruptedTurn).
        if (turn.noReply && !controller.signal.aborted) {
          const held = await recordNoReply(sessionId!, turn.noReply, turnStartedAt).catch(() => false);
          if (!held && !step) await keepFailedSend(payload, sessionId, turn.noReply);
        }
      } catch (err) {
        if (controller.signal.aborted) {
          stepEnd = { end: 'stopped' };
          return;
        }
        if (isCronReadOnlyError(err)) {
          stepEnd = { end: 'failed', error: CRON_READ_ONLY_ERROR };
          // Nothing was stored, and a retry would be refused again, so no failed send is kept,
          // unless it waited: then the window no longer has the text.
          persistDebugLog('chat-turn', 'cron session read-only', { requestId });
          if (getHeldSend(requestId)) await keep({ reason: 'unreachable', error: CRON_READ_ONLY_ERROR });
          send(sender, 'hermes-chat:error', { requestId, error: CRON_READ_ONLY_ERROR });
          return;
        }
        // A refused rewind has its own message; a room's or Continue's error is Hermes's own.
        const error = payload.rewind
          ? describeRewindError(err)
          : isChannel || continuing || err instanceof ModelMovedError
            ? errorText(err)
            : unreachableError(agentSlug, err);
        // Hermes refused the prompt, or the connection was lost before it answered.
        const refused = !step?.submitting || err instanceof JsonRpcGatewayError;
        stepEnd = refused ? { end: 'failed', error } : { end: 'unknown' };
        await keep({ reason: 'unreachable', error });
        send(sender, 'hermes-chat:error', { requestId, error });
      } finally {
        // Stopped between its wait and its prompt: nothing else has kept it.
        // A failure leaves it stored for the next launch, and the turn still gives up its place.
        if (getHeldSend(requestId)) {
          await keepHeldUnsent(requestId, { reason: 'withdrawn' }, { sessionId }).catch((error: unknown) => {
            persistDebugLog('chat-turn', 'held send not kept', { requestId, error: errorName(error) });
          });
        }
        try {
          finishTurn({
            requestId,
            chatTurn,
            place,
            unrun,
            endWindowUnrun,
            sessionId,
            windowSessionId,
            sentAt,
            turnStartedAt,
            replied,
            writingVoiceName: turnVoice.name,
            chipVoiceId: turnVoice.message ? turnVoice.chipVoiceId : null,
            roomVoiceNotes,
          });
        } finally {
          // After the turn is off the running list, so a next step doesn't wait on this one.
          step?.ended(stepEnd ?? { end: 'failed', error: STEP_TURN_FAILED });
        }
      }
    })();
    opened.handedOver = true;

    return { success: true, requestId, sessionId: returnedId, ...(writingVoiceName ? { writingVoiceName } : {}) };
  } catch (err) {
    return failSend(err);
  }
}

/**
 * Sends one plan step the way a typed message is sent, after any turn the chat already has, and
 * resolves with how its turn ended. Its events go to every window. A failure keeps no failed-send
 * record. Rejects only when `onSubmitted` did, once the turn is over.
 */
export async function runPlanStepTurn(input: {
  sessionId: string;
  text: string;
  signal: AbortSignal;
  /** Hermes accepted the prompt. The turn's end isn't reported until this resolves. */
  onSubmitted(): Promise<void>;
  /** The turn started or stopped waiting in line. */
  onHeld(held: boolean): void;
}): Promise<StepTurnEnd> {
  const { sessionId, text, signal } = input;
  await whenChatIdle(screenIdsFor(sessionId), signal);
  if (signal.aborted) return { end: 'stopped' };

  const requestId = randomUUID();
  let ended: (end: StepTurnEnd) => void = () => undefined;
  const done = new Promise<StepTurnEnd>((resolve) => {
    ended = resolve;
  });
  let notNoted: { error: unknown } | null = null;
  const step: StepTurn = {
    onSubmitted: async () => {
      try {
        await input.onSubmitted();
      } catch (error) {
        // The turn is running either way, so it is followed to its end before this is raised.
        notNoted = { error };
      }
    },
    onHeld: (held) => input.onHeld(held),
    ended: (end) => ended(end),
    submitting: false,
    inTask: false,
  };
  // `queued`: a turn Hermes runs that Boundary doesn't know of, or one sent while this one was
  // being prepared, is waited out rather than redirected.
  const starting = startChatTurn(
    everyWindow(),
    { requestId, sessionId, messages: [{ role: 'user', content: text }], queued: true },
    { step }
  );
  // The turn is open as soon as the call returns, so Stop finds it from here.
  const stop = (): void => void abortTurn({ requestId }, 'stopped');
  signal.addEventListener('abort', stop, { once: true });
  try {
    const result = await starting;
    if (!step.inTask) {
      // Without a task, a successful start is a Stop that landed while the turn was prepared.
      if (signal.aborted || (result.success && !result.posted)) ended({ end: 'stopped' });
      else ended({ end: 'failed', error: result.error ?? STEP_TURN_FAILED });
    }
    const end = await done;
    if (notNoted) throw (notNoted as { error: unknown }).error;
    return end;
  } catch (err) {
    if (step.inTask) throw err;
    endRunningTurn(requestId);
    return { end: 'failed', error: errorText(err) };
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** Stop a turn by its request id, or every turn of a chat when `sessionId` is given. */
export function handleHermesChatCancel(payload: HermesChatCancelPayload): IpcResult {
  persistDebugLog('chat-turn', 'turn cancel', {
    requestId: payload.requestId,
    reason: payload.reason ?? 'stopped',
    ...(payload.via ? { via: payload.via } : {}),
  });
  // The reason rides on the signal so the turn can note how its reply ended.
  abortTurn({ requestId: payload.requestId, sessionId: payload.sessionId }, payload.reason ?? 'stopped');
  if (payload.requestId) void stopStoredSend(payload.requestId);
  return { success: true };
}

/**
 * Empties every module-level map, set and cache above, as a fresh import would leave them.
 * Running turns are dropped without aborting them, the same as discarding the module.
 */
export function resetHermesChatSessionsForTests(): void {
  resetRunningTurnsForTests();
  localThreads.clear();
  dmPlaceholderIds.clear();
  webuiOnlyThreadIds.clear();
  unlistedNewChats.clear();
  lastGatewaySessions = null;
  resetAgentSessionsForTests();
  webuiCache = null;
  webuiChanged = false;
  webuiFetch = null;
  listing = null;
  queuedListing = null;
}
