/**
 * Held sends across a quit or a crash (workload plan Phase 1). A send that has to wait in line is
 * stored before the window hears of it, and stays until Hermes accepts its prompt or it is kept as
 * an unsent message. One marked `submitting` may have reached Hermes, so it is never sent again by
 * itself. Logs carry ids and counts only.
 */
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type {
  HermesCancelledSend,
  HermesChatMessage,
  HermesChatStartErrorCode,
  HermesChatStartPayload,
  HermesChatStartResult,
  HermesChatThreadSummary,
  HermesNoReply,
  HermesRunningTurn,
} from '../../../../shared/types/hermesChat';
import { BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import { errorName, errorText } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import { getMainWindow } from '../../windows';
import { activeAssistantStackIdentity, hermesAgentsStoreName } from '../assistantStackIdentity';
import {
  addFailedTurn,
  agentDeleted,
  appendChannelPost,
  dropHeldSend,
  foldRuntimeRecords,
  getFailedChat,
  getHeldSend,
  type HeldSend,
  keepHeldSend,
  listHeldSends,
  markSubmitting,
  replaceHeldSend,
  setSessionAgentSlug,
} from './hermesAgentStore';
import { channelForSession } from './hermesChannels';
import { setConversationProjectId } from './hermesChatProjects';
import { getStoredHermesProject } from './hermesProjectStore';
import { abortTurn, agentHeld, broadcastRunning, hasTurn, setStoredHeldSource } from './hermesRunningTurns';
import { chatIdsFor, distinctIds, storedIdFor } from './hermesSessionIds';
import { broadcastSessionsChanged } from './hermesSessionsChanged';

const AGENT_DELETED_ERROR = 'The agent this was sent to was deleted, so it wasn’t sent.';
const CHANNEL_REMOVED_ERROR = 'This channel was removed before your message was sent.';

/** The parts of the send path the chat module registers, so this one needn't import it. */
export interface HeldSendRunner {
  /** A cancelled send was all its chat had, so its row goes. */
  forgetChat(storedSessionId: string): void;
  /** Sends a stored message the normal way, so agent, project and privacy are checked again. */
  start(sender: WebContents, held: HeldSend): Promise<HermesChatStartResult>;
  /** Keeps a message as an unsent one with Retry, and drops its stored send. */
  keepFailed(
    payload: HermesChatStartPayload,
    sessionId: string,
    noReply: HermesNoReply,
    errorCode?: HermesChatStartErrorCode
  ): Promise<unknown>;
}

let runner: HeldSendRunner | null = null;
/** Set once quitting: what is stored then stays for the next launch. */
let quitting = false;
/** The stacks whose stored sends this run has taken up, by their store's name. */
const resumed = new Set<string>();

/** Stored sends as windows list turns, so a chat reads as held before its send is resumed. */
function storedHeldTurns(): HermesRunningTurn[] {
  return listHeldSends()
    .filter((held) => !held.submitting)
    .map(({ requestId, storedSessionId, sentAt, payload, postId }) => ({
      requestId,
      sessionIds: distinctIds([storedSessionId, ...chatIdsFor(storedSessionId)]),
      agentSlug: payload.agentSlug ?? null,
      startedAt: new Date(sentAt).toISOString(),
      admission: 'held' as const,
      // Its channel shows it already, so it can't be cancelled.
      ...(postId ? { posted: true as const } : {}),
    }));
}
setStoredHeldSource(storedHeldTurns);

export function setHeldSendRunner(next: HeldSendRunner): void {
  runner = next;
}

const lastUser = (payload: HermesChatStartPayload): HermesChatMessage | undefined =>
  [...payload.messages].reverse().find((m) => m.role === 'user');
const textOf = (payload: HermesChatStartPayload): string => lastUser(payload)?.content?.trim() ?? '';
const titleOf = (text: string): string => (text.length > 48 ? `${text.slice(0, 48)}…` : text || 'New chat');

export function storeHeldSend(send: Omit<HeldSend, 'storedSessionId' | 'payload'> & {
  sessionId: string;
  agentSlug: string;
  payload: HermesChatStartPayload;
}): void {
  const { sessionId, agentSlug, payload, ...rest } = send;
  const storedSessionId = storedIdFor(sessionId);
  const { queued: _queued, ...kept } = payload;
  const message = lastUser(payload);
  keepHeldSend({
    ...rest,
    storedSessionId,
    payload: {
      ...kept,
      requestId: send.requestId,
      sessionId: storedSessionId,
      agentSlug,
      messages: message ? [message] : [],
    },
  });
}

function heldOfChat(sessionId: string): HeldSend[] {
  const ids = distinctIds([sessionId, storedIdFor(sessionId), ...chatIdsFor(sessionId)]);
  return listHeldSends().filter((held) => ids.includes(held.storedSessionId));
}

export function hasHeldSend(sessionId: string): boolean {
  return heldOfChat(sessionId).length > 0;
}

/** A deleted agent's chats are gone, so its message goes to a new chat with the built-in one. */
function keepInNewChat(held: HeldSend): void {
  const id = randomUUID();
  const text = textOf(held.payload);
  setSessionAgentSlug(id, BUILTIN_ASSISTANT_SLUG);
  // Its project's rules still cover a Retry.
  const projectId = held.projectId && getStoredHermesProject(held.projectId) ? held.projectId : null;
  setConversationProjectId([id], projectId);
  const { writingVoiceId } = held.payload;
  addFailedTurn(
    id,
    { title: titleOf(text), agentSlug: BUILTIN_ASSISTANT_SLUG, local: true },
    {
      text,
      noReply: { reason: 'unreachable', error: AGENT_DELETED_ERROR },
      at: new Date(held.sentAt).toISOString(),
      ...(writingVoiceId ? { writingVoiceId } : {}),
    }
  );
  dropHeldSend(held.requestId);
  broadcastSessionsChanged();
}

/**
 * A stored send won't go: keep its message where the user finds it. Leaves it stored while
 * quitting, unless it may have reached Hermes, and while its agent is being deleted.
 */
export async function keepHeldUnsent(
  requestId: string,
  noReply: HermesNoReply,
  opts: { sessionId?: string; errorCode?: HermesChatStartErrorCode } = {}
): Promise<void> {
  const held = getHeldSend(requestId);
  if (!held || (quitting && !held.submitting)) return;
  const { payload } = held;
  const agentSlug = payload.agentSlug ?? BUILTIN_ASSISTANT_SLUG;
  if (!held.room && agentHeld(agentSlug)) return;
  // Marked before anything is written elsewhere: a crash from here on may leave a second unsent
  // copy, never a send.
  markSubmitting(requestId);
  // A Continue has no message of the user's.
  if (payload.continue) return dropHeldSend(requestId);
  // Also a chat made into a channel while its send waited.
  const channel = channelForSession(held.storedSessionId);
  if (channel) {
    appendChannelPost(channel.sessionId, { id: held.postId ?? requestId, content: textOf(payload), delivery: 'posted' });
    return dropHeldSend(requestId);
  }
  if (!held.room && agentDeleted(agentSlug)) return keepInNewChat(held);
  // An Edit's new text is in no row of Hermes's, so it is kept as a message of its own.
  const edited = payload.rewind && payload.rewind.expectedText.trim() !== textOf(payload);
  persistDebugLog('chat-turn', 'held send kept unsent', { requestId, reason: noReply.reason });
  await runner?.keepFailed(
    edited ? { ...payload, rewind: undefined, retry: undefined } : payload,
    opts.sessionId ?? held.storedSessionId,
    noReply,
    opts.errorCode
  );
}

/** Stops the turn of a send the user took back; its message isn't kept. */
function discard(requestId: string): void {
  dropHeldSend(requestId);
  abortTurn({ requestId }, 'discarded');
  // A stored send with no turn is listed from the store, so its listing goes now.
  broadcastRunning();
}

/**
 * **Cancel** on a held send: it is dropped, and its text and voice chip go back to the composer.
 * Null once it may have reached Hermes, or its channel already shows it.
 */
export function cancelHeldSend(requestId: string): HermesCancelledSend | null {
  const held = getHeldSend(requestId);
  if (!held || held.submitting || held.postId) return null;
  discard(requestId);
  const { storedSessionId, payload } = held;
  const newChat =
    held.newChat === true && !hasHeldSend(storedSessionId) && !getFailedChat(storedSessionId)?.turns.length;
  if (newChat) {
    runner?.forgetChat(storedSessionId);
    broadcastSessionsChanged();
  }
  persistDebugLog('chat-turn', 'held send cancelled', { requestId });
  const { writingVoiceId } = payload;
  return {
    // A Continue has no message of the user's.
    text: payload.continue ? '' : textOf(payload),
    // A Retry's or a Continue's last message was on screen before this send, so Cancel leaves it there.
    ...(payload.continue || payload.retry || payload.rewind?.expectedText.trim() === textOf(payload) ? { resent: true as const } : {}),
    ...(writingVoiceId ? { writingVoiceId } : {}),
    ...(newChat ? { newChat: true as const } : {}),
  };
}

/** **Stop** on a stored send that has no turn yet: it stays as an unsent message. */
export async function stopStoredSend(requestId: string): Promise<void> {
  if (hasTurn(requestId) || !getHeldSend(requestId)) return;
  await alone(requestId, () => keepHeldUnsent(requestId, { reason: 'withdrawn' }));
  broadcastRunning();
}

export function discardHeldSendsOfChat(sessionId: string): void {
  for (const held of heldOfChat(sessionId)) discard(held.requestId);
}

/**
 * A Retry of the chat's last message while that is stored but not started yet (the stack is still
 * coming up) takes its place under the Retry's request id, so it goes once.
 */
export function adoptHeldForRetry(payload: HermesChatStartPayload, requestId: string): HeldSend | null {
  if (!(payload.retry || payload.rewind) || !payload.sessionId) return null;
  const found = heldOfChat(payload.sessionId).at(-1);
  if (!found || hasTurn(found.requestId) || textOf(found.payload) !== textOf(payload)) return null;
  if (payload.rewind) {
    // A rewind of a row Hermes holds is a held message only when that message is the same rewind.
    const { rewind } = found.payload;
    if (rewind?.rowId !== payload.rewind.rowId || rewind?.userOrdinal !== payload.rewind.userOrdinal) return null;
  } else {
    // A later unsent message with the same text is the one on screen last.
    const at = getFailedChat(payload.sessionId)?.turns.at(-1)?.at;
    if (at && Date.parse(at) > found.sentAt) return null;
  }
  const { submitting: _again, ...held } = found;
  const adopted: HeldSend = { ...held, requestId, payload: { ...held.payload, requestId } };
  replaceHeldSend(found.requestId, adopted);
  return adopted;
}

/** One record that can't be handled must not stop the others. It stays stored. */
async function alone(requestId: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    persistDebugLog('chat-turn', 'held send not handled', { requestId, error: errorName(error) });
  }
}

/** After an agent delete: keeps the messages its stopped turns left stored. */
export async function keepHeldSendsOfAgent(slug: string): Promise<void> {
  for (const held of listHeldSends()) {
    if (held.room || held.payload.agentSlug !== slug || hasTurn(held.requestId)) continue;
    await alone(held.requestId, () => keepHeldUnsent(held.requestId, { reason: 'withdrawn' }));
  }
  broadcastRunning();
}

/**
 * Takes every stored send's turn out of line before the stack stops, and writes nothing. One on its
 * way to Hermes is left to finish. Returns how many were taken out.
 */
export function holdSendsForQuit(): number {
  quitting = true;
  let count = 0;
  for (const held of listHeldSends()) {
    if (!held.submitting) count += abortTurn({ requestId: held.requestId }, 'quit');
  }
  return count;
}

/** A sender for turns no window asked for: the main window, if it is up. */
function resumeSender(): WebContents {
  return getMainWindow()?.webContents ?? ({ isDestroyed: () => true } as WebContents);
}

async function resume(requestId: string): Promise<void> {
  const stored = getHeldSend(requestId);
  if (!stored || quitting || hasTurn(requestId)) return;
  foldRuntimeRecords(stored.storedSessionId);
  const held = getHeldSend(requestId)!;
  persistDebugLog('chat-turn', 'held send resumed', { requestId, sessionId: held.storedSessionId });
  if (held.room && !channelForSession(held.storedSessionId)) {
    // It was written to the channel's members, so it doesn't go to the chat the channel left.
    return keepHeldUnsent(requestId, { reason: 'unreachable', error: CHANNEL_REMOVED_ERROR });
  }
  try {
    const result = await runner!.start(resumeSender(), held);
    if (!result.success) {
      await keepHeldUnsent(
        requestId,
        { reason: 'unreachable', ...(result.error ? { error: result.error } : {}) },
        { sessionId: result.sessionId, errorCode: result.errorCode }
      );
    } else if (!hasTurn(requestId)) {
      // It ended without a turn: stopped while its session was looked up.
      await keepHeldUnsent(requestId, { reason: 'withdrawn' });
    }
  } catch (error) {
    await keepHeldUnsent(requestId, { reason: 'unreachable', error: errorText(error) });
  }
}

/**
 * Once per launch for each stack, when it is up and its model applied: sends what an earlier run
 * left waiting. Each chat's first send takes its place in line before this returns its promise,
 * under the time it was first sent. Resolves with how many it took up.
 */
export async function resumeHeldSends(): Promise<number> {
  const stack = hermesAgentsStoreName(activeAssistantStackIdentity());
  if (resumed.has(stack) || !runner) return 0;
  resumed.add(stack);
  // A send held in this run has its turn already.
  const left = listHeldSends().filter((held) => !hasTurn(held.requestId));
  const chats = new Map<string, string[]>();
  const sentMaybe: HeldSend[] = [];
  for (const held of left) {
    if (held.submitting) sentMaybe.push(held);
    else chats.set(held.storedSessionId, [...(chats.get(held.storedSessionId) ?? []), held.requestId]);
  }
  if (left.length > 0) persistDebugLog('chat-turn', 'held sends resumed', { count: left.length });
  // Started first, so no wait here comes before their places in line. One chat's sends go one after
  // another: the first may give the chat a new session.
  const sends = [...chats.values()].map(async (requestIds) => {
    for (const requestId of requestIds) {
      await alone(requestId, () => resume(requestId));
      // One that ended without a turn is no longer listed.
      broadcastRunning();
    }
  });
  for (const { requestId, storedSessionId } of sentMaybe) {
    await alone(requestId, async () => {
      foldRuntimeRecords(storedSessionId);
      await keepHeldUnsent(requestId, { reason: 'unknown' });
    });
  }
  await Promise.all(sends);
  return left.length;
}

/** Stored messages where they were sent, so a reopened chat shows what is waiting. */
export function withHeldSends(
  messages: HermesChatMessage[],
  sessionIds: Array<string | null | undefined>
): HermesChatMessage[] {
  const held = distinctIds(sessionIds.flatMap((id) => (id ? heldOfChat(id).map((h) => h.requestId) : [])))
    .map((requestId) => getHeldSend(requestId)!)
    .filter(({ payload, postId, submitting, requestId }) => {
      // Shown already: by its channel's post, by the row it retries, or by Hermes.
      if (postId || payload.continue || (submitting && hasTurn(requestId))) return false;
      if (payload.rewind) return payload.rewind.expectedText.trim() !== textOf(payload);
      const failed = payload.retry && payload.sessionId ? getFailedChat(payload.sessionId) : null;
      return failed?.turns.at(-1)?.text !== textOf(payload);
    });
  const merged = [...messages];
  for (const { payload, sentAt } of held) {
    const timestamp = sentAt / 1000;
    const next = merged.findIndex((m) => m.timestamp != null && m.timestamp > timestamp);
    merged.splice(next < 0 ? merged.length : next, 0, {
      role: 'user',
      content: textOf(payload),
      timestamp,
      localOnly: true,
    });
  }
  return merged;
}

/** A row for each chat that exists only as a held send: Hermes stores none before a prompt. */
export function withHeldChats(
  sessions: HermesChatThreadSummary[],
  storedIdOf: (id: string) => string
): HermesChatThreadSummary[] {
  const listed = new Set(sessions.map((s) => storedIdOf(s.id)));
  // Oldest first, so a chat with several is named by its first.
  const unlisted = new Map<string, HeldSend>();
  for (const held of listHeldSends()) {
    const { storedSessionId: id, room } = held;
    if (!room && !listed.has(id) && !unlisted.has(id)) unlisted.set(id, held);
  }
  const rows = [...unlisted.values()].map(({ storedSessionId, sentAt, payload }): HermesChatThreadSummary => {
    const at = new Date(sentAt).toISOString();
    const title = titleOf(textOf(payload));
    return { id: storedSessionId, title, createdAt: at, updatedAt: at, source: 'boundary', agentSlug: payload.agentSlug };
  });
  return [...rows, ...sessions];
}

export function resetHeldSendsForTests(): void {
  quitting = false;
  resumed.clear();
}
