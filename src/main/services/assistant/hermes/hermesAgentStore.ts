import Store from 'electron-store';
import { randomUUID } from 'node:crypto';
import type {
  HermesChatBranchInfo,
  HermesChatDelivery,
  HermesChatStartPayload,
  HermesFailedChat,
  HermesFailedTurn,
  HermesLastOpened,
  HermesNoReply,
  HermesReplyEnding,
  WritingVoiceMark,
} from '../../../../shared/types/hermesChat';
import { type AgentProfile, BUILTIN_ASSISTANT_SLUG, type DeletedAgent } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelPostRecord, ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import type { SessionProjectMark } from '../../../../shared/types/hermesProjectTypes';
import type {
  ChatInferenceProvider,
  PoolServedTurn,
  SessionInferenceMark,
  TurnWindow,
  SessionInferenceOverride,
} from '../../../../shared/types/inference';
import { BUILTIN_AGENT_FALLBACK } from '../../../../shared/hermesAgentIdentity';
import { newestFirst } from '../../../../shared/utils/sort';
import { isVisibleChatProvider } from '../../../../shared/inferenceDisplay';
import {
  type AssistantStackIdentity,
  activeAssistantStackIdentity,
  hermesAgentsStoreName,
} from '../assistantStackIdentity';
import { readStoreFromMemory } from '../../storeMemoryCache';
import {
  addToolCalls,
  addWords,
  ledgerEntriesOf,
  mergeLedgers,
  type ChatCrossingLedger,
  type LedgerEntry,
  type WordsServed,
} from '../../../../shared/chatCrossingLedger';
import type { TurnToolCall } from '../../../../shared/boundaryCrossings';
import { withBuiltinAgentName } from './builtinAgentName';
import {
  type AgentThreadMaps,
  type AgentThreadScope,
  agentThreadId,
  withAgentThread,
} from '../../../../shared/agentThreads';
import type { ProjectAgentCrossing, ProjectAgentMembership } from '../../../../shared/projectAgents';

export interface SessionMeta {
  agentSlug: string;
  channelId?: string;
  inference?: SessionInferenceOverride;
  /** Set when the session was branched from another chat. */
  branch?: HermesChatBranchInfo;
  /**
   * ADR 0024: the project the chat lives in (a DM: the folder it works in). Null is No
   * project; absent means not filed yet, which the chat list resolves once from its cwd.
   */
  projectId?: string | null;
  /** A writing voice kept for this chat (ADR 0056 §6); replaces the agent's voices. */
  writingVoiceId?: string;
  /** When Boundary last sent a message in this chat. */
  lastSentAt?: string;
}

/** Assistant-message ordinal → agent that spoke it (per session). */
export interface SpeakerEntry {
  ordinal: number;
  agentSlug: string;
}

export interface HermesAgentsStoreShape {
  /** The stack root these records belong to (informational; the file name is the key). */
  stackRoot?: string;
  agents: AgentProfile[];
  /**
   * Each personality's Home thread (its standing DM before quiet start). The built-in has chats,
   * not a thread (ADR 0023).
   */
  standingDmByAgent: Record<string, string | null>;
  /**
   * Each personality's thread in a project, by agent slug and project id (quiet start decision 9).
   * Absent until the first is made.
   */
  projectThreadsByAgent?: Record<string, Record<string, string | null>>;
  /** Session → agent ownership (Hermes chats, DMs, side chats) + optional channel link. */
  sessionMeta: Record<string, SessionMeta>;
  channels: ChannelRecord[];
  lastOpened: HermesLastOpened | null;
  /** Ordered assistant speakers per session (survives reload). */
  sessionSpeakers: Record<string, SpeakerEntry[]>;
  /** Durable channel user lines (0009 posts + wakes). */
  channelPosts: Record<string, ChannelPostRecord[]>;
  /** Switch markers shown in the transcript without entering Hermes history. */
  sessionInferenceMarks: Record<string, SessionInferenceMark[]>;
  /** Turns a confidential pool answered, by session, newest POOL_TURN_LIMIT kept (ADR 0047). */
  poolServedTurns?: Record<string, PoolServedTurn[]>;
  /**
   * When each turn ran, by session, newest POOL_TURN_LIMIT kept, so a reply is matched to the one
   * turn that was running when it was written, whatever served it.
   */
  sessionTurnWindows?: Record<string, StoredTurnWindow[]>;
  /**
   * What left each chat (boundary zones decision 10): destinations, kinds, counts and times only,
   * never content. Least recently active chats past POOL_SESSION_LIMIT drop first.
   */
  sessionCrossings?: Record<string, LedgerEntry[]>;
  /** When this store began keeping `sessionCrossings`; turns before it weren't counted. */
  crossingsSince?: string;
  /** Kept writing voice marks by session (ADR 0056 §6). */
  sessionWritingVoiceMarks: Record<string, WritingVoiceMark[]>;
  /** Project moves and DM folder changes, shown in the transcript only (ADR 0024). */
  sessionProjectMarks: Record<string, SessionProjectMark[]>;
  /**
   * How cut-short replies ended, by session and Hermes row id. Hermes saves the partial
   * text but not why it stopped, so the Stopped / Interrupted markers survive a reload.
   */
  replyEndings: Record<string, Record<string, HermesReplyEnding>>;
  /** The writing voice each reply was written in, by assistant row id (ADR 0056 §6). */
  replyWritingVoices: Record<string, Record<string, string>>;
  /** The voice chip a message was sent with, by user row id, so Retry and Edit keep it. */
  promptWritingVoices: Record<string, Record<string, string>>;
  /** Why a reply never came, by session and the unanswered user row id. */
  noReplies: Record<string, Record<string, HermesNoReply>>;
  /** Failed sends Hermes holds nothing for, by stored session id or Boundary's local id. */
  failedChats?: Record<string, HermesFailedChat>;
  /** Sends waiting in line that Hermes hasn't accepted, by request id (`heldSends.ts`). */
  heldSends?: Record<string, HeldSend>;
  /** Mentions: replies newer than this are unseen (ADR 0023 §6). Null until first read. */
  mentionsSeenAt: string | null;
  /**
   * Set once WebUI chats filed under No project before Boundary read WebUI's folder have been
   * filed again from it (ADR 0024 amendment). Absent until that pass has run.
   */
  webuiRefiledAt?: string;
  /**
   * The orchestrator agent Boundary set up (its profile slug) and whether its profile has
   * the kanban toolset yet. Absent until it has been created.
   */
  orchestrator?: OrchestratorRecord;
  /**
   * Runtime → stored Hermes session ids, so an id the renderer or a record kept from an earlier
   * run still resolves to its session. Oldest entries drop past SESSION_ALIAS_LIMIT.
   */
  sessionAliases?: Record<string, string>;
  /**
   * Per room session, the hash of the SOUL.md each agent last had sent there as turn context.
   * Hermes keeps turn context in the session's history, so it is sent again only when the
   * file changes. Not moved with the room: a new session hasn't seen it.
   */
  roomSoulsSent?: Record<string, Record<string, string>>;
  /** The writing voice guide each member was last sent in full in a room, as `voiceId:hash`. */
  roomVoicesSent?: Record<string, Record<string, string>>;
  /** Which agents are in which projects (quiet start decision 8). Absent until first read. */
  projectAgents?: ProjectAgentMembership;
  /** Agents added to each project, as crossings for the project, by project id; newest last. */
  projectCrossings?: Record<string, ProjectAgentCrossing[]>;
  /** Agents the owner deleted, for the names on their old channel replies. Not exported. */
  deletedAgents?: DeletedAgent[];
}

/** A send stored from the moment it has to wait until Hermes accepts it. */
export interface HeldSend {
  requestId: string;
  /** The chat's stored id, or Boundary's local one. */
  storedSessionId: string;
  /** When it was sent (ms): its place in line. */
  sentAt: number;
  /** `prompt.submit` has begun, so Hermes may have it: it is never sent again by itself. */
  submitting?: true;
  /** A channel's message. */
  room?: true;
  /** Its chat held nothing before it. */
  newChat?: true;
  /** The post that already shows it in its channel. */
  postId?: string;
  /** What the check of what changed during the wait compares with. */
  private?: true;
  projectId?: string;
  /** The send, with only its last user message. Chat content, so never logged. */
  payload: HermesChatStartPayload;
}

export interface OrchestratorRecord {
  slug: string;
  kanbanEnabled: boolean;
}

const BUILTIN_ASSISTANT: AgentProfile = BUILTIN_AGENT_FALLBACK;

const STORE_DEFAULTS: HermesAgentsStoreShape = {
  agents: [BUILTIN_ASSISTANT],
  standingDmByAgent: {},
  sessionMeta: {},
  channels: [],
  lastOpened: null,
  sessionSpeakers: {},
  channelPosts: {},
  sessionInferenceMarks: {},
  sessionWritingVoiceMarks: {},
  sessionProjectMarks: {},
  replyEndings: {},
  replyWritingVoices: {},
  promptWritingVoices: {},
  noReplies: {},
  mentionsSeenAt: null,
};

const stores = new Map<string, Store<HermesAgentsStoreShape>>();
/** The identity object is reused while it is unchanged, so its store name is too. */
let named: { identity: AssistantStackIdentity; name: string } | null = null;

/**
 * The records for the stack this session talks to (one file per stack; see
 * assistantStackIdentity).
 */
function store(): Store<HermesAgentsStoreShape> {
  const identity = activeAssistantStackIdentity();
  if (named?.identity !== identity) named = { identity, name: hermesAgentsStoreName(identity) };
  const { name } = named;
  let opened = stores.get(name);
  if (!opened) {
    // Read from memory: the chat list reads this store several times per chat.
    opened = readStoreFromMemory(
      new Store<HermesAgentsStoreShape>({ name, defaults: { ...STORE_DEFAULTS } })
    );
    opened.set('stackRoot', identity.root);
    rekeyRowNotesToStoredIds(opened);
    stores.set(name, opened);
  }
  return opened;
}

/** Notes kept per session and Hermes row id, which belong under the session's stored id. */
const ROW_NOTE_KEYS = ['replyEndings', 'noReplies', 'replyWritingVoices', 'promptWritingVoices'] as const;

/**
 * Moves row notes written under a runtime id to the stored id it is an alias of. Older builds
 * wrote reply endings and no-reply notes (and, before that, writing voices) under the runtime
 * id, which a restart replaces, so a chat reloaded by its stored id lost them. A note already
 * under the stored id wins for the same row. Runtime ids no longer in the alias list stay put.
 */
export function rekeyRowNotesToStoredIds(
  opened: Pick<Store<HermesAgentsStoreShape>, 'get' | 'set'>
): void {
  const aliases = opened.get('sessionAliases') ?? {};
  for (const key of ROW_NOTE_KEYS) {
    const all = opened.get(key) as Record<string, Record<string, unknown>> | undefined;
    if (!all) continue;
    const next = { ...all };
    let moved = false;
    for (const [id, notes] of Object.entries(all)) {
      const storedId = aliases[id];
      if (!storedId || storedId === id) continue;
      next[storedId] = { ...notes, ...(next[storedId] ?? {}) };
      delete next[id];
      moved = true;
    }
    if (moved) opened.set(key, next as never);
  }
}

function ensureBuiltin(): AgentProfile[] {
  const agents = store().get('agents') ?? [];
  if (!agents.some((a) => a.slug === BUILTIN_ASSISTANT_SLUG)) {
    const next = [BUILTIN_ASSISTANT, ...agents];
    store().set('agents', next);
    return next;
  }
  return agents;
}

/** The stored agents, with the built-in agent under the name its source gives, if any. */
export function listStoredAgents(): AgentProfile[] {
  return ensureBuiltin().map(withBuiltinAgentName);
}

/**
 * The built-in agent's display name for text main builds (approval cards, OS dialogs), as the
 * renderer shows it (ADR 0023 §8): the stored record under its name source's answer, if any.
 */
export function builtinAgentDisplayName(): string {
  return (listStoredAgents().find((a) => a.slug === BUILTIN_ASSISTANT_SLUG) ?? BUILTIN_ASSISTANT).displayName;
}

export function getStoredAgent(slug: string): AgentProfile | null {
  return listStoredAgents().find((a) => a.slug === slug) ?? null;
}

export function upsertStoredAgent(agent: AgentProfile): void {
  // The stored records, so a supplied name for the built-in agent is never written back.
  const agents = ensureBuiltin().filter((a) => a.slug !== agent.slug);
  // Built-in agent always first.
  if (agent.builtIn || agent.slug === BUILTIN_ASSISTANT_SLUG) {
    store().set('agents', [agent, ...agents.filter((a) => a.slug !== BUILTIN_ASSISTANT_SLUG)]);
  } else {
    const builtin = agents.find((a) => a.slug === BUILTIN_ASSISTANT_SLUG) ?? BUILTIN_ASSISTANT;
    const rest = agents.filter((a) => a.slug !== BUILTIN_ASSISTANT_SLUG);
    store().set('agents', [builtin, ...rest.filter((a) => a.slug !== agent.slug), agent]);
  }
  if (agent.slug === BUILTIN_ASSISTANT_SLUG) return;
  const standing = getStandingDmMap();
  if (!(agent.slug in standing)) {
    standing[agent.slug] = null;
    store().set('standingDmByAgent', standing);
  }
}

/**
 * Set an agent's two writing voices on its stored row (ADR 0056 §5), leaving every other field
 * as stored, so the built-in agent's supplied name is never written. Null for an unknown slug.
 */
export function updateStoredAgentVoices(
  slug: string,
  voices: { chatRepliesVoiceId: string | null; draftsVoiceId: string | null }
): AgentProfile | null {
  const agents = ensureBuiltin();
  const stored = agents.find((a) => a.slug === slug);
  if (!stored) return null;
  const next = { ...stored, chatRepliesVoiceId: voices.chatRepliesVoiceId, draftsVoiceId: voices.draftsVoiceId };
  store().set('agents', agents.map((a) => (a.slug === slug ? next : a)));
  return withBuiltinAgentName(next);
}

/** Standing DMs by personality. */
export function getStandingDmMap(): Record<string, string | null> {
  return { ...(store().get('standingDmByAgent') ?? {}) };
}

export function setStandingDmSessionId(agentSlug: string, sessionId: string | null): void {
  if (agentSlug === BUILTIN_ASSISTANT_SLUG) return;
  const map = getStandingDmMap();
  map[agentSlug] = sessionId;
  store().set('standingDmByAgent', map);
}

/** Every agent thread: Home threads and project threads (quiet start decision 9). */
export function getAgentThreadMaps(): Required<AgentThreadMaps> {
  return {
    standingDmByAgent: getStandingDmMap(),
    projectThreadsByAgent: structuredClone(store().get('projectThreadsByAgent') ?? {}),
  };
}

/** The agent's thread for a scope: null for Home, else a project id. */
export function getAgentThreadId(agentSlug: string, scope: AgentThreadScope): string | null {
  return agentThreadId(getAgentThreadMaps(), agentSlug, scope);
}

export function setAgentThreadId(
  agentSlug: string,
  scope: AgentThreadScope,
  sessionId: string | null
): void {
  if (scope === null) {
    setStandingDmSessionId(agentSlug, sessionId);
    return;
  }
  if (agentSlug === BUILTIN_ASSISTANT_SLUG) return;
  store().set(
    'projectThreadsByAgent',
    withAgentThread(getAgentThreadMaps(), agentSlug, scope, sessionId).projectThreadsByAgent
  );
}

export function getSessionAgentSlug(sessionId: string): string | null {
  for (const row of metaRowsFor(sessionId)) {
    if (row.agentSlug) return row.agentSlug;
  }
  return null;
}

/**
 * A session's records: its own, then those kept under runtime ids that stand for it (newest
 * first). A turn can be recorded under the runtime id it ran on before its stored id is known.
 */
function metaRowsFor(sessionId: string): SessionMeta[] {
  const meta = store().get('sessionMeta') ?? {};
  const rows = [meta[sessionId]];
  const aliases = store().get('sessionAliases') ?? {};
  const runtimeIds = Object.keys(aliases).filter((id) => aliases[id] === sessionId);
  for (const id of runtimeIds.reverse()) rows.push(meta[id]);
  return rows.filter((row): row is SessionMeta => Boolean(row));
}

export function getSessionChannelId(sessionId: string): string | null {
  return store().get('sessionMeta')?.[sessionId]?.channelId ?? null;
}

export function setSessionAgentSlug(sessionId: string, agentSlug: string): void {
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  const prior = meta[sessionId];
  meta[sessionId] = {
    ...prior,
    agentSlug,
  };
  store().set('sessionMeta', meta);
}

/** Merges `fields` into a session's meta, keeping its agent slug (the built-in agent's when unset). */
function updateSessionMeta(sessionId: string, fields: Partial<SessionMeta>): void {
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  const prior = meta[sessionId];
  meta[sessionId] = {
    ...prior,
    agentSlug: prior?.agentSlug ?? getSessionAgentSlug(sessionId) ?? BUILTIN_ASSISTANT_SLUG,
    ...fields,
  };
  store().set('sessionMeta', meta);
}

export function setSessionChannelId(sessionId: string, channelId: string): void {
  updateSessionMeta(sessionId, { channelId });
}

export function clearSessionChannelId(sessionId: string): void {
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  const prior = meta[sessionId];
  if (!prior) return;
  const { channelId: _drop, ...rest } = prior;
  meta[sessionId] = rest;
  store().set('sessionMeta', meta);
}

/** The stored project; `undefined` when the session has never been filed. */
export function getSessionProjectId(sessionId: string): string | null | undefined {
  const row = metaRowsFor(sessionId).find((r) => 'projectId' in r);
  if (!row) return undefined;
  return row.projectId ?? null;
}

/** When Boundary last sent a message in the chat, under any id it ran with. */
export function getSessionLastSentAt(sessionId: string): string | null {
  let latest: string | null = null;
  for (const { lastSentAt } of metaRowsFor(sessionId)) {
    if (lastSentAt && (!latest || lastSentAt > latest)) latest = lastSentAt;
  }
  return latest;
}

export function setSessionLastSentAt(sessionId: string, at: string): void {
  updateSessionMeta(sessionId, { lastSentAt: at });
}

/** File several sessions in one write (the chat list's one-time filing, Move). */
export function setSessionProjectIds(entries: Record<string, string | null>): void {
  const ids = Object.keys(entries);
  if (ids.length === 0) return;
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  for (const id of ids) {
    const prior = meta[id];
    meta[id] = {
      ...prior,
      agentSlug: prior?.agentSlug ?? getSessionAgentSlug(id) ?? BUILTIN_ASSISTANT_SLUG,
      projectId: entries[id],
    };
  }
  store().set('sessionMeta', meta);
}

export function listSessionProjectMarks(sessionId: string): SessionProjectMark[] {
  return [...(store().get('sessionProjectMarks')?.[sessionId] ?? [])];
}

export function appendSessionProjectMark(
  sessionId: string,
  input: Omit<SessionProjectMark, 'id' | 'at'>
): SessionProjectMark {
  const mark: SessionProjectMark = { id: randomUUID(), at: new Date().toISOString(), ...input };
  const all = { ...(store().get('sessionProjectMarks') ?? {}) };
  all[sessionId] = [...(all[sessionId] ?? []), mark];
  store().set('sessionProjectMarks', all);
  return mark;
}

/** Undo drops the move's mark, wherever the session's marks are kept. */
export function removeSessionProjectMark(markId: string): void {
  const all = { ...(store().get('sessionProjectMarks') ?? {}) };
  let changed = false;
  for (const [id, marks] of Object.entries(all)) {
    const kept = marks.filter((m) => m.id !== markId);
    if (kept.length !== marks.length) {
      all[id] = kept;
      changed = true;
    }
  }
  if (changed) store().set('sessionProjectMarks', all);
}

/**
 * The chat's override, or null. One naming a provider a chat can't pick, such as one that left
 * the catalog, reads as none, so the chat follows its project or the app (ADR 0074 §9).
 */
export function getSessionInference(sessionId: string): SessionInferenceOverride | null {
  const inference = store().get('sessionMeta')?.[sessionId]?.inference;
  return inference && isVisibleChatProvider(inference.provider) ? inference : null;
}

export function setSessionInference(
  sessionId: string,
  inference: SessionInferenceOverride
): void {
  updateSessionMeta(sessionId, {
    inference: {
      provider: inference.provider,
      modelId: inference.modelId.trim(),
      ...(inference.fallbacks?.length ? { fallbacks: inference.fallbacks } : {}),
    },
  });
}

export function clearSessionInference(sessionId: string): void {
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  const prior = meta[sessionId];
  if (!prior?.inference) return;
  const { inference: _drop, ...rest } = prior;
  meta[sessionId] = rest;
  store().set('sessionMeta', meta);
}

export function clearSessionInferenceForProvider(provider: ChatInferenceProvider): void {
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  let changed = false;
  for (const [id, row] of Object.entries(meta)) {
    if (row.inference?.provider !== provider) continue;
    const { inference: _drop, ...rest } = row;
    meta[id] = rest;
    changed = true;
  }
  if (changed) store().set('sessionMeta', meta);
}

/**
 * Point chat overrides for a provider at its newly saved model. The chip only offers each
 * provider's saved model, so an override means "this provider", not a frozen model id.
 */
export function retargetSessionInferenceModel(
  provider: ChatInferenceProvider,
  modelId: string
): void {
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  let changed = false;
  for (const [id, row] of Object.entries(meta)) {
    if (row.inference?.provider !== provider || row.inference.modelId === modelId) continue;
    meta[id] = { ...row, inference: { ...row.inference, modelId } };
    changed = true;
  }
  if (changed) store().set('sessionMeta', meta);
}

export function getSessionWritingVoice(sessionId: string): string | null {
  return store().get('sessionMeta')?.[sessionId]?.writingVoiceId ?? null;
}

/** Keep a writing voice for a chat, or clear it with null. */
export function setSessionWritingVoice(sessionId: string, voiceId: string | null): void {
  if (voiceId) {
    updateSessionMeta(sessionId, { writingVoiceId: voiceId });
    return;
  }
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  const prior = meta[sessionId];
  if (!prior?.writingVoiceId) return;
  const { writingVoiceId: _drop, ...rest } = prior;
  meta[sessionId] = rest;
  store().set('sessionMeta', meta);
}

/**
 * Move a kept voice and its marks from one id to another (a runtime id to the stored id), so
 * they outlast a stack restart. A voice already kept under `to` stays.
 */
export function moveSessionWritingVoice(from: string, to: string): void {
  if (!from || !to || from === to) return;
  const kept = getSessionWritingVoice(from);
  if (kept) {
    if (!getSessionWritingVoice(to)) updateSessionMeta(to, { writingVoiceId: kept });
    setSessionWritingVoice(from, null);
  }
  mergeMarks('sessionWritingVoiceMarks', from, to);
}

/** Sessions that keep `voiceId`, for a delete. */
export function listSessionsKeepingWritingVoice(voiceId: string): string[] {
  return Object.entries(store().get('sessionMeta') ?? {})
    .filter(([, meta]) => meta.writingVoiceId === voiceId)
    .map(([id]) => id);
}

export function listSessionWritingVoiceMarks(sessionId: string): WritingVoiceMark[] {
  return [...(store().get('sessionWritingVoiceMarks')?.[sessionId] ?? [])];
}

export function appendSessionWritingVoiceMark(
  sessionId: string,
  input: Pick<WritingVoiceMark, 'kind' | 'voiceId' | 'voiceName'>,
  at: Date = new Date()
): WritingVoiceMark {
  const mark: WritingVoiceMark = { id: randomUUID(), at: at.toISOString(), ...input };
  const all = { ...(store().get('sessionWritingVoiceMarks') ?? {}) };
  all[sessionId] = [...(all[sessionId] ?? []), mark];
  store().set('sessionWritingVoiceMarks', all);
  return mark;
}

export function listSessionInferenceMarks(sessionId: string): SessionInferenceMark[] {
  return [...(store().get('sessionInferenceMarks')?.[sessionId] ?? [])];
}

export function appendSessionInferenceMark(
  sessionId: string,
  input: Pick<SessionInferenceMark, 'kind' | 'provider' | 'modelId' | 'sharedBy'>,
  at: Date = new Date()
): SessionInferenceMark {
  const mark: SessionInferenceMark = {
    id: randomUUID(),
    at: at.toISOString(),
    kind: input.kind,
    provider: input.provider,
    modelId: input.modelId,
    ...(input.sharedBy ? { sharedBy: input.sharedBy } : {}),
  };
  const all = { ...(store().get('sessionInferenceMarks') ?? {}) };
  all[sessionId] = [...(all[sessionId] ?? []), mark];
  store().set('sessionInferenceMarks', all);
  return mark;
}

/**
 * A turn's window as stored. `run` names the app run that opened it, so a window left open by a
 * run that quit mid-turn can be told apart from a turn still running.
 */
export interface StoredTurnWindow extends TurnWindow {
  run: string;
}

/** The most pool turns kept per session; older ones drop first. */
const POOL_TURN_LIMIT = 200;
/**
 * The most chats whose pool turns and turn windows are kept. A chat deleted in Hermes is never
 * reported as deleted (`session.list` leaves some live chats out too), so the chats with the oldest
 * latest entry drop first; an old chat loses its provider lines rather than a live one.
 */
const POOL_SESSION_LIMIT = 1_000;

/** `all` without its least recently active chats past `POOL_SESSION_LIMIT`, by each list's newest `at`. */
function keepRecentSessions<T>(all: Record<string, T[]>, at: (item: T) => string): Record<string, T[]> {
  const ids = Object.keys(all);
  if (ids.length <= POOL_SESSION_LIMIT) return all;
  const latest = (id: string): string => all[id].reduce((max, item) => (at(item) > max ? at(item) : max), '');
  const newestFirst = ids.map((id) => ({ id, latest: latest(id) })).sort((a, b) => b.latest.localeCompare(a.latest));
  return Object.fromEntries(newestFirst.slice(0, POOL_SESSION_LIMIT).map(({ id }) => [id, all[id]]));
}

export function listPoolServedTurns(sessionId: string): PoolServedTurn[] {
  return [...(store().get('poolServedTurns')?.[sessionId] ?? [])];
}

/** Records which provider answered a pool turn. Ids, names and the level only, never message text. */
export function appendPoolServedTurn(sessionId: string, turn: PoolServedTurn): void {
  const record: PoolServedTurn = {
    at: turn.at,
    windowStartedAt: turn.windowStartedAt,
    modelId: turn.modelId,
    providerId: turn.providerId,
    providerName: turn.providerName,
    level: turn.level,
    ...(turn.levelCapReason ? { levelCapReason: turn.levelCapReason } : {}),
    moved: turn.moved,
    mixedProviders: turn.mixedProviders === true,
  };
  const all = { ...(store().get('poolServedTurns') ?? {}) };
  all[sessionId] = [...(all[sessionId] ?? []), record].slice(-POOL_TURN_LIMIT);
  store().set('poolServedTurns', keepRecentSessions(all, (t) => t.at));
}

export function listSessionTurnWindows(sessionId: string): StoredTurnWindow[] {
  return [...(store().get('sessionTurnWindows')?.[sessionId] ?? [])];
}

/** Records that a turn began, whatever answers it. Times and the run only. */
export function appendSessionTurnWindow(sessionId: string, window: StoredTurnWindow): void {
  const record: StoredTurnWindow = { startedAt: window.startedAt, endedAt: window.endedAt, run: window.run };
  const all = { ...(store().get('sessionTurnWindows') ?? {}) };
  all[sessionId] = [...(all[sessionId] ?? []), record].slice(-POOL_TURN_LIMIT);
  store().set('sessionTurnWindows', keepRecentSessions(all, (w) => w.startedAt));
}

/** Ends the open window that began at `startedAt`. False when the session has no such window. */
export function closeSessionTurnWindow(sessionId: string, startedAt: string, endedAt: string): boolean {
  const all = { ...(store().get('sessionTurnWindows') ?? {}) };
  const windows = all[sessionId] ?? [];
  const index = windows.findIndex((w) => w.startedAt === startedAt && w.endedAt === null);
  if (index < 0) return false;
  all[sessionId] = windows.map((w, i) => (i === index ? { ...w, endedAt } : w));
  store().set('sessionTurnWindows', all);
  return true;
}

/** When this store began keeping what left each chat, set the first time it is asked. */
function crossingsSince(): string {
  const since = store().get('crossingsSince');
  if (since) return since;
  const now = new Date().toISOString();
  store().set('crossingsSince', now);
  return now;
}

/** The id and every id the alias table ties to it: its stored id and the runtime ids of either. */
export function sessionIdsOf(sessionId: string): string[] {
  const aliases = store().get('sessionAliases') ?? {};
  const stored = aliases[sessionId] ?? sessionId;
  const ids = new Set([sessionId, stored]);
  for (const [runtime, target] of Object.entries(aliases)) if (target === stored) ids.add(runtime);
  return [...ids];
}

/**
 * What left the chat, as the inspector lists it (boundary zones decision 10): the lists under the
 * id and its runtime or stored ids, merged, since a turn writes under the id it ran with.
 */
export function getSessionCrossings(sessionId: string): ChatCrossingLedger {
  const all = store().get('sessionCrossings') ?? {};
  const entries = sessionIdsOf(sessionId).reduce<LedgerEntry[]>(
    (merged, id) => mergeLedgers(merged, ledgerEntriesOf(all[id])),
    []
  );
  return { since: crossingsSince(), entries };
}

function updateSessionCrossings(sessionId: string, update: (entries: LedgerEntry[]) => LedgerEntry[]): void {
  crossingsSince();
  const all = { ...(store().get('sessionCrossings') ?? {}) };
  const before = ledgerEntriesOf(all[sessionId]);
  const after = update(before);
  if (after.length === before.length && after.every((entry, i) => entry === before[i])) return;
  all[sessionId] = after;
  store().set('sessionCrossings', keepRecentSessions(all, (entry) => entry.lastAt));
}

/**
 * Adds a turn's tool calls to what left the chat. Only each call's kind, zone and destination are
 * kept: the host of its URL argument, or Boundary's label for the tool's destination.
 */
export function recordSessionToolCrossings(sessionId: string, calls: readonly TurnToolCall[], at: Date): void {
  if (!sessionId || calls.length === 0) return;
  updateSessionCrossings(sessionId, (entries) => addToolCalls(entries, calls, at.toISOString()));
}

/** Adds the provider that answered a turn, when it is at the edge or outside. */
export function recordSessionWordsCrossing(sessionId: string, words: WordsServed, at: Date): void {
  if (!sessionId || words.zone === 'inside') return;
  updateSessionCrossings(sessionId, (entries) => addWords(entries, words, at.toISOString()));
}

/** Removes what left a chat, with the chat. */
export function deleteSessionCrossings(...sessionIds: string[]): void {
  const all = { ...(store().get('sessionCrossings') ?? {}) };
  const ids = sessionIds.flatMap(sessionIdsOf);
  if (!ids.some((id) => id in all)) return;
  for (const id of ids) delete all[id];
  store().set('sessionCrossings', all);
}

function moveSessionCrossings(fromId: string, toId: string): void {
  const all = { ...(store().get('sessionCrossings') ?? {}) };
  const from = ledgerEntriesOf(all[fromId]);
  if (from.length === 0) return;
  all[toId] = mergeLedgers(ledgerEntriesOf(all[toId]), from);
  delete all[fromId];
  store().set('sessionCrossings', all);
}

/** Moves one session's list under another id, oldest first, keeping the newest `limit`. */
type MarksKey = 'sessionWritingVoiceMarks' | 'sessionProjectMarks' | 'sessionInferenceMarks';

/** Append `from`'s marks to `to`'s, skipping ids `to` already has, and drop `from`'s list. */
function mergeMarks(key: MarksKey, from: string, to: string): void {
  const all = { ...((store().get(key) as Record<string, { id: string }[]> | undefined) ?? {}) };
  const moving = all[from] ?? [];
  if (moving.length === 0) return;
  const seen = new Set((all[to] ?? []).map((m) => m.id));
  all[to] = [...(all[to] ?? []), ...moving.filter((m) => !seen.has(m.id))];
  delete all[from];
  store().set(key, all as never);
}

function moveSessionList<T>(key: 'poolServedTurns' | 'sessionTurnWindows', fromId: string, toId: string, at: (item: T) => string): void {
  const all = { ...((store().get(key) as Record<string, T[]> | undefined) ?? {}) };
  const from = all[fromId] ?? [];
  if (from.length === 0) return;
  all[toId] = [...(all[toId] ?? []), ...from].sort((a, b) => at(a).localeCompare(at(b))).slice(-POOL_TURN_LIMIT);
  delete all[fromId];
  store().set(key, all as never);
}

export function getReplyEndings(sessionId: string): Record<string, HermesReplyEnding> {
  return { ...(store().get('replyEndings')?.[sessionId] ?? {}) };
}

export function setReplyEnding(sessionId: string, rowId: number, ending: HermesReplyEnding): void {
  const all = { ...(store().get('replyEndings') ?? {}) };
  all[sessionId] = { ...(all[sessionId] ?? {}), [String(rowId)]: ending };
  store().set('replyEndings', all);
}

export function getReplyWritingVoices(sessionId: string): Record<string, string> {
  return { ...(store().get('replyWritingVoices')?.[sessionId] ?? {}) };
}

export function setReplyWritingVoice(sessionId: string, rowId: number, voiceName: string): void {
  const all = { ...(store().get('replyWritingVoices') ?? {}) };
  all[sessionId] = { ...(all[sessionId] ?? {}), [String(rowId)]: voiceName };
  store().set('replyWritingVoices', all);
}

export function getPromptWritingVoice(sessionId: string, userRowId: number): string | null {
  return store().get('promptWritingVoices')?.[sessionId]?.[String(userRowId)] ?? null;
}

export function setPromptWritingVoice(sessionId: string, userRowId: number, voiceId: string): void {
  const all = { ...(store().get('promptWritingVoices') ?? {}) };
  all[sessionId] = { ...(all[sessionId] ?? {}), [String(userRowId)]: voiceId };
  store().set('promptWritingVoices', all);
}

export function getNoReplies(sessionId: string): Record<string, HermesNoReply> {
  return { ...(store().get('noReplies')?.[sessionId] ?? {}) };
}

export function setNoReply(sessionId: string, userRowId: number, noReply: HermesNoReply): void {
  const all = { ...(store().get('noReplies') ?? {}) };
  all[sessionId] = { ...(all[sessionId] ?? {}), [String(userRowId)]: noReply };
  store().set('noReplies', all);
}

export function getSessionBranch(sessionId: string): HermesChatBranchInfo | null {
  return store().get('sessionMeta')?.[sessionId]?.branch ?? null;
}

export function setSessionBranch(sessionId: string, branch: HermesChatBranchInfo): void {
  updateSessionMeta(sessionId, { branch });
}

/** A branch keeps its parent's chat override; unlike migrate, the parent keeps it too. */
export function copySessionInference(fromId: string, toId: string): void {
  const inference = getSessionInference(fromId);
  if (inference) setSessionInference(toId, inference);
}

/** The stored id a runtime id stands for, or the id itself. */
export function resolveStoredSessionId(sessionId: string): string {
  return store().get('sessionAliases')?.[sessionId] ?? sessionId;
}

export function listFailedChats(): Record<string, HermesFailedChat> {
  return store().get('failedChats') ?? {};
}

export function getFailedChat(sessionId: string): HermesFailedChat | null {
  return listFailedChats()[resolveStoredSessionId(sessionId)] ?? null;
}

/** Adds a failed send to its chat's record, starting the record from `chat` if it has none. */
export function addFailedTurn(
  sessionId: string,
  chat: Omit<HermesFailedChat, 'turns'>,
  turn: Omit<HermesFailedTurn, 'id'>
): void {
  const key = resolveStoredSessionId(sessionId);
  const chats = listFailedChats();
  const prior = chats[key] ?? { ...chat, turns: [] };
  store().set('failedChats', {
    ...chats,
    [key]: { ...prior, turns: [...prior.turns, { id: randomUUID(), ...turn }] },
  });
}

/**
 * Retry of the chat's latest failed send failed too: its error becomes the new one, in place.
 * False when that send isn't the latest one on record, so nothing changed.
 */
export function replaceFailedTurn(
  sessionId: string,
  text: string,
  failure: Pick<HermesFailedTurn, 'noReply' | 'errorCode'>
): boolean {
  const key = resolveStoredSessionId(sessionId);
  const chats = listFailedChats();
  const prior = chats[key];
  const last = prior?.turns.at(-1);
  if (!prior || last?.text !== text) return false;
  const { errorCode: _old, ...kept } = last;
  store().set('failedChats', {
    ...chats,
    [key]: { ...prior, turns: [...prior.turns.slice(0, -1), { ...kept, ...failure }] },
  });
  return true;
}

/** The voice chip of the chat's latest failed send with this text, for its Retry. */
export function getFailedTurnWritingVoice(sessionId: string, text: string): string | null {
  const turns = getFailedChat(sessionId)?.turns ?? [];
  return turns.findLast((t) => t.text === text)?.writingVoiceId ?? null;
}

/** Deletes a chat Boundary holds only as failed sends, with its per-session records. */
export function deleteFailedChat(sessionId: string): void {
  const key = resolveStoredSessionId(sessionId);
  const { [key]: _deleted, ...chats } = listFailedChats();
  store().set('failedChats', chats);
  const { [key]: _meta, ...meta } = store().get('sessionMeta') ?? {};
  store().set('sessionMeta', meta);
  // What left the chat, its pool turns and turn windows go too, under either of its ids.
  deleteSessionCrossings(key, sessionId);
  for (const listKey of ['poolServedTurns', 'sessionTurnWindows'] as const) {
    const lists = { ...((store().get(listKey) as Record<string, unknown[]> | undefined) ?? {}) };
    if (!(key in lists) && !(sessionId in lists)) continue;
    delete lists[key];
    delete lists[sessionId];
    store().set(listKey, lists as never);
  }
}

/** The session id changed: the record follows, and the chat now has a Hermes session. */
function moveFailedChat(fromId: string, toId: string): void {
  const fromKey = resolveStoredSessionId(fromId);
  const toKey = resolveStoredSessionId(toId);
  const chats = listFailedChats();
  const moving = chats[fromKey];
  if (!moving || fromKey === toKey) return;
  const { [fromKey]: _moved, ...rest } = chats;
  const { local: _local, ...kept } = moving;
  const turns = [...(chats[toKey]?.turns ?? []), ...moving.turns].sort((a, b) =>
    a.at.localeCompare(b.at)
  );
  store().set('failedChats', { ...rest, [toKey]: { ...kept, ...chats[toKey], turns } });
}

/** Without the records that hold no message to send or show: they must not break the chat list. */
export function listHeldSends(): HeldSend[] {
  return Object.values(store().get('heldSends') ?? {})
    .filter((send) => send?.requestId && send.storedSessionId && Array.isArray(send.payload?.messages))
    .sort((a, b) => a.sentAt - b.sentAt);
}

export function getHeldSend(requestId: string): HeldSend | null {
  return store().get('heldSends')?.[requestId] ?? null;
}

export function keepHeldSend(send: HeldSend): void {
  store().set('heldSends', { ...(store().get('heldSends') ?? {}), [send.requestId]: send });
}

/** Puts a stored send under another request id in one write, so it can't be stored twice. */
export function replaceHeldSend(requestId: string, send: HeldSend): void {
  const { [requestId]: _replaced, ...rest } = store().get('heldSends') ?? {};
  store().set('heldSends', { ...rest, [send.requestId]: send });
}

export function dropHeldSend(requestId: string): void {
  if (!getHeldSend(requestId)) return;
  const { [requestId]: _dropped, ...rest } = store().get('heldSends') ?? {};
  store().set('heldSends', rest);
}

export function markSubmitting(requestId: string): void {
  const send = getHeldSend(requestId);
  if (send) keepHeldSend({ ...send, submitting: true });
}

function moveHeldSends(fromId: string, toId: string): void {
  const from = resolveStoredSessionId(fromId);
  const to = resolveStoredSessionId(toId);
  if (from === to) return;
  for (const send of listHeldSends()) {
    if (send.storedSessionId === from) keepHeldSend({ ...send, storedSessionId: to });
  }
}

/**
 * Carries what is kept under a chat's runtime ids to its stored id. After a restart those ids are
 * dead, and a session that takes the chat over moves only what is under the id it replaces.
 */
export function foldRuntimeRecords(storedId: string): void {
  for (const id of sessionIdsOf(storedId)) if (id !== storedId) moveSessionRecords(id, storedId);
}

/**
 * A chat's session id changed (a resume, an offline placeholder replaced): carry what belongs
 * to the chat, not the id. Any new per-session record that belongs to the chat moves here.
 * Today that is:
 * - the failed-chat record (its turns merge with any already under `toId`)
 * - the inference override, the project (ADR 0024) and the writing voice, each only when
 *   `toId` has none of its own (the inference override always wins from `fromId`)
 * - the writing-voice, project and inference transcript marks
 * - pool-served turns and turn windows
 * - what left the chat (counts merge)
 * - its held sends
 * Speakers and channel posts stay where they are; they have their own ordering rules.
 */
export function moveSessionRecords(fromId: string, toId: string): void {
  if (!fromId || !toId || fromId === toId) return;
  moveFailedChat(fromId, toId);
  moveHeldSends(fromId, toId);
  const meta = { ...(store().get('sessionMeta') ?? {}) };
  const from = meta[fromId];
  const to = meta[toId];
  const carriesProject = Boolean(from && 'projectId' in from) && !(to && 'projectId' in to);
  const carriesVoice = Boolean(from?.writingVoiceId) && !to?.writingVoiceId;
  if (from?.inference || carriesProject || carriesVoice) {
    meta[toId] = {
      ...(to ?? { agentSlug: from!.agentSlug ?? BUILTIN_ASSISTANT_SLUG }),
      ...(from!.inference ? { inference: from!.inference } : {}),
      ...(carriesProject ? { projectId: from!.projectId ?? null } : {}),
      ...(carriesVoice ? { writingVoiceId: from!.writingVoiceId } : {}),
    };
    store().set('sessionMeta', meta);
  }
  mergeMarks('sessionWritingVoiceMarks', fromId, toId);
  mergeMarks('sessionProjectMarks', fromId, toId);
  moveSessionList<PoolServedTurn>('poolServedTurns', fromId, toId, (turn) => turn.at);
  moveSessionList<StoredTurnWindow>('sessionTurnWindows', fromId, toId, (w) => w.startedAt);
  mergeMarks('sessionInferenceMarks', fromId, toId);
  moveSessionCrossings(fromId, toId);
}

export function listStoredChannels(): ChannelRecord[] {
  return [...(store().get('channels') ?? [])].sort(newestFirst);
}

export function getStoredChannel(channelId: string): ChannelRecord | null {
  return listStoredChannels().find((c) => c.id === channelId) ?? null;
}

export function getChannelBySessionId(sessionId: string): ChannelRecord | null {
  return listStoredChannels().find((c) => c.sessionId === sessionId) ?? null;
}

/** Leaves out deleted agents: a turn or a create that began before a delete holds the old members. */
export function upsertStoredChannel(channel: ChannelRecord): void {
  const channels = listStoredChannels().filter((c) => c.id !== channel.id);
  const memberSlugs = channel.memberSlugs.filter((slug) => !agentDeleted(slug));
  store().set('channels', [...channels, { ...channel, memberSlugs }]);
}

export function deleteStoredChannel(channelId: string): void {
  store().set('channels', listStoredChannels().filter((c) => c.id !== channelId));
}

export function getLastOpened(): HermesLastOpened | null {
  return store().get('lastOpened') ?? null;
}

export function setLastOpened(value: HermesLastOpened | null): void {
  store().set('lastOpened', value);
}

export function getSessionSpeakers(sessionId: string): SpeakerEntry[] {
  return [...(store().get('sessionSpeakers')?.[sessionId] ?? [])];
}

export function appendSessionSpeaker(sessionId: string, agentSlug: string): number {
  const all = { ...(store().get('sessionSpeakers') ?? {}) };
  const list = [...(all[sessionId] ?? [])];
  const ordinal = list.length;
  list.push({ ordinal, agentSlug });
  all[sessionId] = list;
  store().set('sessionSpeakers', all);
  return ordinal;
}

/**
 * Move speaker records from one session key to another, appended after what is there and
 * renumbered, so ordinals keep matching the stored transcript's assistant turns in order.
 */
export function migrateSessionSpeakers(fromId: string, toId: string): void {
  if (!fromId || !toId || fromId === toId) return;
  const all = { ...(store().get('sessionSpeakers') ?? {}) };
  const from = all[fromId] ?? [];
  if (from.length === 0) return;
  const merged = [...(all[toId] ?? []), ...from].map((entry, ordinal) => ({
    ordinal,
    agentSlug: entry.agentSlug,
  }));
  all[toId] = merged;
  delete all[fromId];
  store().set('sessionSpeakers', all);
}

export function getMentionsSeenAt(): string | null {
  return store().get('mentionsSeenAt') ?? null;
}

export function setMentionsSeenAt(at: string): void {
  store().set('mentionsSeenAt', at);
}

export function getWebuiRefiledAt(): string | null {
  return store().get('webuiRefiledAt') ?? null;
}

export function setWebuiRefiledAt(at: string): void {
  store().set('webuiRefiledAt', at);
}

const SESSION_ALIAS_LIMIT = 500;

export function getStoredSessionAlias(runtimeId: string): string | null {
  return store().get('sessionAliases')?.[runtimeId] ?? null;
}

export function setStoredSessionAlias(runtimeId: string, storedId: string): void {
  const aliases = store().get('sessionAliases') ?? {};
  if (aliases[runtimeId] === storedId) return;
  const next = { ...aliases, [runtimeId]: storedId };
  const keys = Object.keys(next);
  for (const key of keys.slice(0, Math.max(0, keys.length - SESSION_ALIAS_LIMIT))) delete next[key];
  store().set('sessionAliases', next);
}

export function getOrchestratorRecord(): OrchestratorRecord | null {
  return store().get('orchestrator') ?? null;
}

export function setOrchestratorRecord(record: OrchestratorRecord): void {
  store().set('orchestrator', record);
}

/** Every session id Boundary has linked to a room, in the order they were recorded. */
export function listSessionsForChannel(channelId: string): string[] {
  const meta = store().get('sessionMeta') ?? {};
  return Object.entries(meta)
    .filter(([, value]) => value.channelId === channelId)
    .map(([id]) => id);
}

export function listChannelPosts(sessionId: string): ChannelPostRecord[] {
  return [...(store().get('channelPosts')?.[sessionId] ?? [])];
}

export function appendChannelPost(
  sessionId: string,
  input: { id?: string; content: string; delivery: HermesChatDelivery }
): ChannelPostRecord {
  // A held send gives its post an id, so one sent again after a crash isn't posted twice.
  const there = input.id ? listChannelPosts(sessionId).find((p) => p.id === input.id) : undefined;
  if (there) return there;
  const post: ChannelPostRecord = {
    id: input.id ?? randomUUID(),
    content: input.content,
    createdAt: new Date().toISOString(),
    delivery: input.delivery,
  };
  const all = { ...(store().get('channelPosts') ?? {}) };
  const current = listChannelPosts(sessionId);
  all[sessionId] = [...current, post];
  store().set('channelPosts', all);
  return post;
}

export function consumeUnconsumedPosted(sessionId: string): ChannelPostRecord[] {
  const all = { ...(store().get('channelPosts') ?? {}) };
  const list = listChannelPosts(sessionId);
  const now = new Date().toISOString();
  const unread = list.filter((p) => p.delivery === 'posted' && !p.consumedAt);
  if (unread.length === 0) return [];
  const unreadIds = new Set(unread.map((p) => p.id));
  all[sessionId] = list.map((p) =>
    unreadIds.has(p.id) ? { ...p, consumedAt: now } : p
  );
  store().set('channelPosts', all);
  return unread;
}

export function migrateChannelPosts(fromId: string, toId: string): void {
  if (!fromId || !toId || fromId === toId) return;
  const all = { ...(store().get('channelPosts') ?? {}) };
  const from = listChannelPosts(fromId);
  if (from.length === 0) return;
  const seen = new Set(listChannelPosts(toId).map((p) => p.id));
  // Keep the room in time order however the two lists interleave.
  const merged = [...listChannelPosts(toId), ...from.filter((p) => !seen.has(p.id))].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );
  all[toId] = merged;
  delete all[fromId];
  store().set('channelPosts', all);
}

export function setChannelPostAssistantCount(
  sessionId: string,
  postId: string,
  assistantCount: number
): void {
  const all = { ...(store().get('channelPosts') ?? {}) };
  const list = listChannelPosts(sessionId);
  all[sessionId] = list.map((p) =>
    p.id === postId ? { ...p, assistantCount } : p
  );
  store().set('channelPosts', all);
}

export function getRoomSoulSent(roomKey: string, agentSlug: string): string | null {
  return store().get('roomSoulsSent')?.[roomKey]?.[agentSlug] ?? null;
}

export function setRoomSoulSent(roomKey: string, agentSlug: string, hash: string): void {
  const all = { ...(store().get('roomSoulsSent') ?? {}) };
  all[roomKey] = { ...(all[roomKey] ?? {}), [agentSlug]: hash };
  store().set('roomSoulsSent', all);
}

export function getRoomVoiceSent(roomKey: string, agentSlug: string): string | null {
  return store().get('roomVoicesSent')?.[roomKey]?.[agentSlug] ?? null;
}

export function setRoomVoiceSent(roomKey: string, agentSlug: string, hash: string): void {
  const all = { ...(store().get('roomVoicesSent') ?? {}) };
  all[roomKey] = { ...(all[roomKey] ?? {}), [agentSlug]: hash };
  store().set('roomVoicesSent', all);
}

/**
 * A copy of every record for the stack this session talks to, for writing an export (ADR 0070
 * §3). Changing it changes nothing stored.
 */
export function readHermesAgentStoreSnapshot(): HermesAgentsStoreShape {
  ensureBuiltin();
  return structuredClone({ ...STORE_DEFAULTS, ...store().store });
}

/**
 * Writes whole keys of the store, for reapplying an import's records (ADR 0070 §8). The caller
 * builds each value from {@link readHermesAgentStoreSnapshot} with nothing awaited between.
 */
export function writeHermesAgentStoreKeys(patch: Partial<HermesAgentsStoreShape>): void {
  // One write, so a quit or a full disk can't leave half of it.
  const written = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  store().set(written as never);
}

/** Crossings kept per project; the oldest drop first. */
const PROJECT_CROSSING_LIMIT = 200;

/**
 * Project membership for this stack. The first read starts it, so an install that had projects
 * before keeps every agent in each of them (see {@link ProjectAgentMembership}).
 */
export function getProjectAgentMembership(now: () => Date = () => new Date()): ProjectAgentMembership {
  const stored = store().get('projectAgents');
  if (stored) return structuredClone(stored);
  const started: ProjectAgentMembership = { since: now().toISOString(), byProject: {}, newAgents: [] };
  store().set('projectAgents', started);
  return structuredClone(started);
}

export function setProjectAgentMembership(membership: ProjectAgentMembership): void {
  store().set('projectAgents', membership);
}

/**
 * Notes an agent made now, so it starts in no project. `ifStarted` skips it while membership
 * hasn't begun: an agent Boundary first learns of then is one the install already had.
 */
export function noteAgentMade(slug: string, options: { ifStarted?: boolean } = {}): void {
  if (options.ifStarted && !store().get('projectAgents')) return;
  const membership = getProjectAgentMembership();
  if (membership.newAgents.includes(slug)) return;
  setProjectAgentMembership({ ...membership, newAgents: [...membership.newAgents, slug] });
}

export function listProjectCrossings(projectId: string): ProjectAgentCrossing[] {
  return structuredClone(store().get('projectCrossings')?.[projectId] ?? []);
}

export function appendProjectCrossing(projectId: string, crossing: ProjectAgentCrossing): void {
  const all = { ...(store().get('projectCrossings') ?? {}) };
  all[projectId] = [...(all[projectId] ?? []), crossing].slice(-PROJECT_CROSSING_LIMIT);
  store().set('projectCrossings', all);
}

/** Keys that hold one record per session id. */
const SESSION_KEYS = [
  'sessionMeta',
  'sessionSpeakers',
  'channelPosts',
  'sessionInferenceMarks',
  'poolServedTurns',
  'sessionTurnWindows',
  'sessionCrossings',
  'sessionWritingVoiceMarks',
  'sessionProjectMarks',
  'failedChats',
  ...ROW_NOTE_KEYS,
] as const satisfies ReadonlyArray<keyof HermesAgentsStoreShape>;

/** The stored ids of an agent's own conversations: never a channel's session. */
function ownSessionIds(snapshot: HermesAgentsStoreShape, slug: string): Set<string> {
  const storedId = (id: string) => snapshot.sessionAliases?.[id] ?? id;
  const rooms = new Set(snapshot.channels.map((c) => storedId(c.sessionId)));
  for (const [id, meta] of Object.entries(snapshot.sessionMeta)) if (meta.channelId) rooms.add(storedId(id));
  const own = new Set<string>();
  for (const id of Object.keys(snapshot.sessionMeta)) {
    if (getSessionAgentSlug(storedId(id)) === slug) own.add(storedId(id));
  }
  for (const [id, chat] of Object.entries(snapshot.failedChats ?? {})) if (chat.agentSlug === slug) own.add(storedId(id));
  const threads = [snapshot.standingDmByAgent[slug], ...Object.values(snapshot.projectThreadsByAgent?.[slug] ?? {})];
  for (const id of threads) if (id) own.add(storedId(id));
  for (const id of rooms) own.delete(id);
  return own;
}

/** Every id of an agent's own conversations: the stored ids, and the runtime ids that stand for them. */
export function listAgentSessionIds(slug: string): { stored: string[]; all: string[] } {
  const stored = [...ownSessionIds(readHermesAgentStoreSnapshot(), slug)];
  return { stored, all: [...new Set(stored.flatMap(sessionIdsOf))] };
}

/**
 * Removes a deleted agent's records, and keeps its name for its old channel replies. Its own
 * conversations' records go; a channel's stay, with the agent out of its members. Every value is
 * built from one snapshot with nothing awaited, and the store is written once per key. The agent's
 * registry row must be gone first, or the next agent list adds it back.
 */
export function removeStoredAgent(slug: string, at: Date): { sessionIds: string[] } {
  const snapshot = readHermesAgentStoreSnapshot();
  const own = ownSessionIds(snapshot, slug);
  const isOwn = (id: string) => own.has(snapshot.sessionAliases?.[id] ?? id);
  const withoutSlug = <T>(record: Record<string, T> | undefined): Record<string, T> | undefined =>
    record && Object.fromEntries(Object.entries(record).filter(([key]) => key !== slug));
  const withoutSlugInEach = (rooms: Record<string, Record<string, string>> | undefined) =>
    rooms && Object.fromEntries(Object.entries(rooms).map(([room, sent]) => [room, withoutSlug(sent)!]));

  const patch: Partial<HermesAgentsStoreShape> = {
    agents: snapshot.agents.filter((a) => a.slug !== slug),
    standingDmByAgent: withoutSlug(snapshot.standingDmByAgent),
    projectThreadsByAgent: withoutSlug(snapshot.projectThreadsByAgent),
    channels: snapshot.channels.map((c) => ({ ...c, memberSlugs: c.memberSlugs.filter((m) => m !== slug) })),
    roomSoulsSent: withoutSlugInEach(snapshot.roomSoulsSent),
    roomVoicesSent: withoutSlugInEach(snapshot.roomVoicesSent),
  };
  for (const key of SESSION_KEYS) {
    const all = snapshot[key];
    if (all) patch[key] = Object.fromEntries(Object.entries(all).filter(([id]) => !isOwn(id))) as never;
  }
  if (snapshot.sessionAliases) {
    patch.sessionAliases = Object.fromEntries(Object.entries(snapshot.sessionAliases).filter(([id]) => !isOwn(id)));
  }
  const membership = snapshot.projectAgents;
  if (membership) {
    patch.projectAgents = {
      ...membership,
      // A project keeps its entry: with none it would have the default membership.
      byProject: Object.fromEntries(
        Object.entries(membership.byProject).map(([id, slugs]) => [id, slugs.filter((s) => s !== slug)])
      ),
      newAgents: membership.newAgents.filter((s) => s !== slug),
    };
  }
  const opened = snapshot.lastOpened;
  if (opened && opened.kind !== 'channel' && isOwn(opened.id)) patch.lastOpened = null;
  const agent = snapshot.agents.find((a) => a.slug === slug);
  if (agent) {
    patch.deletedAgents = [
      ...(snapshot.deletedAgents ?? []).filter((a) => a.slug !== slug),
      { slug, displayName: agent.displayName, handle: agent.handle, deletedAt: at.toISOString() },
    ];
  }
  writeHermesAgentStoreKeys(patch);
  return { sessionIds: [...own] };
}

export function listDeletedAgents(): DeletedAgent[] {
  return structuredClone(store().get('deletedAgents') ?? []);
}

/** Whether the owner deleted this agent and nothing has made it again. */
export function agentDeleted(slug: string): boolean {
  return listDeletedAgents().some((a) => a.slug === slug) && !getStoredAgent(slug);
}

/** Frees a deleted agent's slug, once nothing left names it. */
export function forgetDeletedAgent(slug: string): void {
  const deleted = listDeletedAgents();
  if (!deleted.some((a) => a.slug === slug)) return;
  store().set('deletedAgents', deleted.filter((a) => a.slug !== slug));
}

/** Test helper — wipe store state. */
export function resetHermesAgentsStoreForTests(
  agents: AgentProfile[] = [BUILTIN_ASSISTANT],
  standingDmByAgent: Record<string, string | null> = {}
): void {
  store().set('agents', agents);
  store().set('standingDmByAgent', standingDmByAgent);
  store().delete('projectThreadsByAgent');
  store().set('sessionMeta', {});
  store().set('failedChats', {});
  store().delete('heldSends');
  store().set('channels', []);
  store().set('lastOpened', null);
  store().set('sessionSpeakers', {});
  store().set('channelPosts', {});
  store().set('sessionInferenceMarks', {});
  store().delete('poolServedTurns');
  store().delete('sessionTurnWindows');
  store().delete('sessionCrossings');
  store().delete('crossingsSince');
  store().set('sessionWritingVoiceMarks', {});
  store().set('sessionProjectMarks', {});
  store().set('replyEndings', {});
  store().set('replyWritingVoices', {});
  store().set('promptWritingVoices', {});
  store().set('noReplies', {});
  store().set('mentionsSeenAt', null);
  store().delete('webuiRefiledAt');
  store().delete('roomSoulsSent');
  store().delete('roomVoicesSent');
  store().delete('projectAgents');
  store().delete('projectCrossings');
  store().delete('deletedAgents');
  store().delete('orchestrator');
}
