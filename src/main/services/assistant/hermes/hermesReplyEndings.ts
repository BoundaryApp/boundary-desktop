import type {
  HermesChatMessage,
  HermesNoReply,
  HermesReplyEnding,
} from '../../../../shared/types/hermesChat';
import { persistDebugLog } from '../../../persistDebugLog';
import { getHermesGatewaySession } from './hermesGatewaySession';
import {
  getFailedChat,
  getNoReplies,
  getReplyEndings,
  getReplyWritingVoices,
  setNoReply,
  setReplyEnding,
  setPromptWritingVoice,
  setReplyWritingVoice,
} from './hermesAgentStore';
import { chatIdsFor, distinctIds } from './hermesSessionIds';

// Stopped and interrupted replies (run-control spec, Phase 1). Hermes saves a stopped
// turn's streamed text but not why it ended, and it may still be winding the turn down
// when the renderer moves on. This module waits for Hermes to confirm the stop before
// the next send on that session, and keeps Boundary's note of how the reply ended.

/** Continue: sent hidden. Hermes kept the partial, so the new reply picks up from it. */
export const CONTINUE_PROMPT =
  'Continue from where you stopped. Do not repeat what you already wrote.';

/** How long the next send waits for Hermes to confirm a stopped turn has ended. */
export const INTERRUPT_SETTLE_MS = 3000;

const settling = new Map<string, Promise<void>>();

/** Resolves once the session's last stopped turn has ended on Hermes (or the wait gave up). */
export function sessionSettled(sessionId: string): Promise<void> {
  return settling.get(sessionId) ?? Promise.resolve();
}

/**
 * Call right before `session.interrupt`. Waits for Hermes's interrupted `message.complete` for
 * the session (or INTERRUPT_SETTLE_MS), then notes how the reply ended against its row.
 * A turn stopped before any text has no reply row: Hermes saves nothing for it, so the
 * note goes on the unanswered user row instead.
 */
export function settleInterruptedTurn(
  sessionId: string,
  ending: HermesReplyEnding,
  hasPartial: boolean
): void {
  const gateway = getHermesGatewaySession();
  const stoppedAt = Date.now();
  const confirmed = new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: () => void = () => undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
      persistDebugLog('chat-turn', 'turn stop settled', { ms: Date.now() - stoppedAt, confirmed: timer !== null });
      timer = null;
      resolve();
    };
    // Only this session's completion counts, and only as `interrupted` when it says how it
    // ended: another chat's completion, or the stopped turn's own normal end, is not the stop.
    unsubscribe = gateway.on('message.complete', (event) => {
      if (event.session_id !== sessionId) return;
      const status = (event.payload as { status?: unknown } | undefined)?.status;
      if (status != null && status !== 'interrupted') return;
      finish();
    });
    timer = setTimeout(() => {
      timer = null;
      finish();
    }, INTERRUPT_SETTLE_MS);
  });
  const settled: Promise<void> = confirmed
    .then(async (): Promise<void> => {
      if (hasPartial) await recordReplyEnding(sessionId, ending);
      else await recordNoReply(sessionId, { reason: ending });
    })
    .catch((): void => undefined)
    .finally((): void => {
      if (settling.get(sessionId) === settled) settling.delete(sessionId);
    });
  settling.set(sessionId, settled);
}

/**
 * Note how the newest reply ended, keyed by its durable Hermes row (spec decision 3), under the
 * stored id: the runtime id the turn ran with is replaced when Hermes or the app restarts.
 */
async function recordReplyEnding(sessionId: string, ending: HermesReplyEnding): Promise<void> {
  const gateway = getHermesGatewaySession();
  const history = await gateway.getSessionHistory(sessionId);
  const last = history[history.length - 1];
  if (last?.role === 'assistant' && last.rowId != null) {
    setReplyEnding(gateway.storedSessionId(sessionId), last.rowId, ending);
  }
}

/** Allowance for a user row stamped just before Boundary noted the turn's start. */
const TURN_ROW_SLACK_S = 2;

/**
 * Note why a turn ended without a reply, keyed by the unanswered user row under the stored id.
 * Only when the transcript ends on that user row: if Hermes saved any reply, there is nothing
 * to note.
 * Returns whether Hermes holds the turn; `startedAt` (ms) tells its row from older ones.
 */
export async function recordNoReply(
  sessionId: string,
  noReply: HermesNoReply,
  startedAt = 0
): Promise<boolean> {
  const gateway = getHermesGatewaySession();
  const history = await gateway.getSessionHistory(sessionId);
  const last = history[history.length - 1];
  if (last?.role === 'user' && last.rowId != null) {
    setNoReply(gateway.storedSessionId(sessionId), last.rowId, noReply);
    return true;
  }
  const since = startedAt / 1000 - TURN_ROW_SLACK_S;
  return history.some((m) => m.role === 'user' && (m.timestamp == null || m.timestamp >= since));
}

/**
 * Note the writing voice a turn's reply was written in (ADR 0056 §6), by the newest assistant
 * row's id, as reply endings are noted. False when the newest row isn't a reply.
 */
export async function recordReplyWritingVoice(
  sessionId: string,
  voiceName: string,
  startedAt: number,
  /** The message's voice chip, kept by its user row so a Retry or Edit of it keeps the voice. */
  chipVoiceId: string | null = null
): Promise<boolean> {
  const gateway = getHermesGatewaySession();
  const history = await gateway.getSessionHistory(sessionId);
  const since = startedAt / 1000 - TURN_ROW_SLACK_S;
  // This turn's own message, then the first reply after it: a queued message may already
  // have landed after the reply, so the newest row isn't necessarily this turn's.
  const asked = history.findIndex(
    (m) => m.role === 'user' && m.timestamp != null && m.timestamp >= since
  );
  const from = asked >= 0 ? asked + 1 : history.length - 1;
  const reply = history.slice(Math.max(0, from)).find((m) => m.role === 'assistant' && m.rowId != null);
  if (!reply || reply.rowId == null) return false;
  if (reply.timestamp != null && reply.timestamp < since) return false;
  // Under the stored id, which outlasts a stack restart (the history read joins both).
  const storedId = gateway.storedSessionId(sessionId);
  setReplyWritingVoice(storedId, reply.rowId, voiceName);
  const askedRow = asked >= 0 ? history[asked].rowId : null;
  if (chipVoiceId && askedRow != null) setPromptWritingVoice(storedId, askedRow, chipVoiceId);
  return true;
}

/**
 * Note each room member's reply with its voice (ADR 0056 §7). Every member's turn is its own
 * prompt, so the i-th user row since the wake started is the i-th member's, and its reply is
 * the first assistant row before the next user row. Returns how many were noted.
 */
export async function recordRoomReplyWritingVoices(
  sessionId: string,
  startedAt: number,
  voiceNames: Array<string | null>
): Promise<number> {
  const gateway = getHermesGatewaySession();
  const history = await gateway.getSessionHistory(sessionId);
  const since = startedAt / 1000 - TURN_ROW_SLACK_S;
  const storedId = gateway.storedSessionId(sessionId);
  let member = -1;
  let noted = 0;
  let pending = false;
  for (const row of history) {
    if (row.timestamp != null && row.timestamp < since) continue;
    if (row.role === 'user') {
      member += 1;
      pending = true;
      continue;
    }
    if (row.role !== 'assistant' || !pending || row.rowId == null) continue;
    pending = false;
    const name = voiceNames[member];
    if (name) {
      setReplyWritingVoice(storedId, row.rowId, name);
      noted += 1;
    }
  }
  return noted;
}

/**
 * Hydrated history with each noted reply's ending, and each unanswered turn's reason. Reads
 * every id the chat goes by: notes are written under the stored id, older ones under the
 * runtime id the turn ran with.
 */
export function withReplyEndings(
  messages: HermesChatMessage[],
  sessionIds: Array<string | null | undefined>
): HermesChatMessage[] {
  const endings: Record<string, HermesReplyEnding> = {};
  const noReplies: Record<string, HermesNoReply> = {};
  const voices: Record<string, string> = {};
  for (const id of distinctIds(sessionIds.flatMap((s) => chatIdsFor(s)))) {
    Object.assign(endings, getReplyEndings(id));
    Object.assign(noReplies, getNoReplies(id));
    Object.assign(voices, getReplyWritingVoices(id));
  }
  if (
    Object.keys(endings).length === 0 &&
    Object.keys(noReplies).length === 0 &&
    Object.keys(voices).length === 0
  ) {
    return messages;
  }
  return messages.map((m, i) => {
    if (m.rowId == null) return m;
    if (m.role === 'assistant') {
      const ending = endings[String(m.rowId)];
      const writingVoiceName = voices[String(m.rowId)];
      if (!ending && !writingVoiceName) return m;
      return { ...m, ...(ending ? { ending } : {}), ...(writingVoiceName ? { writingVoiceName } : {}) };
    }
    // A note only stands while the turn is still unanswered (a later Retry may succeed).
    const noReply = m.role === 'user' ? noReplies[String(m.rowId)] : undefined;
    const answered = messages[i + 1]?.role === 'assistant';
    return noReply && !answered ? { ...m, noReply } : m;
  });
}

/**
 * Hydrated history with the chat's failed sends back where they happened, by time: Hermes has
 * no row for them, and rows are never rewritten to hold them.
 */
export function withFailedTurns(
  messages: HermesChatMessage[],
  sessionIds: Array<string | null | undefined>
): HermesChatMessage[] {
  const id = sessionIds.find((s) => s && getFailedChat(s));
  const chat = id ? getFailedChat(id) : null;
  if (!chat) return messages;
  const merged = [...messages];
  for (const turn of chat.turns) {
    const timestamp = Date.parse(turn.at) / 1000;
    const next = merged.findIndex((m) => m.timestamp != null && m.timestamp > timestamp);
    merged.splice(next < 0 ? merged.length : next, 0, {
      role: 'user',
      content: turn.text,
      timestamp,
      noReply: turn.noReply,
      localOnly: true,
    });
  }
  return merged;
}

export function resetReplyEndingsForTests(): void {
  settling.clear();
}
