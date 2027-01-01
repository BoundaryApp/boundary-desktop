import type { ProposedPlan } from '../../../../shared/stepPlans';
import { randomUUID } from 'node:crypto';
import { listAgentThreads } from '../../../../shared/agentThreads';
import { toUnixSeconds } from '../../../../shared/messageTime';
import { uniqueSlug } from '../../../../shared/utils/slug';
import { newestFirst } from '../../../../shared/utils/sort';
import type {
  HermesChatMessage,
  HermesChatThreadSummary,
  HermesSetLastOpenedPayload,
  HermesSetLastOpenedResult,
} from '../../../../shared/types/hermesChat';
import { type AgentProfile, BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import {
  type ChannelPostRecord,
  type ChannelRecord,
  type HermesChannelAddMemberPayload,
  type HermesChannelAddMemberResult,
  type HermesChannelCreatePayload,
  type HermesChannelCreateResult,
  type HermesChannelDeletePayload,
  type HermesChannelDeleteResult,
  type HermesChannelRenamePayload,
  type HermesChannelRenameResult,
  type HermesChannelsListResult,
  type HermesMakeChannelFromChatPayload,
  type HermesMakeChannelFromChatResult,
  channelSlugFromTitle,
} from '../../../../shared/types/hermesChannelTypes';

import { distinctIds, storedIdFor } from './hermesSessionIds';
import { listStoredHermesProjects } from './hermesProjectStore';
import { getHermesGatewaySession } from './hermesGatewaySession';
import {
  clearSessionChannelId,
  deleteStoredChannel,
  getChannelBySessionId,
  getLastOpened,
  getSessionAgentSlug,
  getSessionChannelId,
  getSessionProjectId,
  getAgentThreadMaps,
  getStoredAgent,
  getStoredChannel,
  listSessionsForChannel,
  listChannelPosts,
  listStoredAgents,
  listStoredChannels,
  migrateChannelPosts,
  migrateSessionSpeakers,
  setLastOpened,
  setSessionAgentSlug,
  setSessionChannelId,
  setSessionProjectIds,
  setAgentThreadId,
  upsertStoredChannel,
} from './hermesAgentStore';
import { errorIdentity, errorText } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';

/** A slug no other room has; `exceptId` lets a renamed room keep its own. */
function uniqueChannelSlug(base: string, exceptId?: string): string {
  return uniqueSlug(
    base || 'channel',
    listStoredChannels()
      .filter((c) => c.id !== exceptId)
      .map((c) => c.slug)
  );
}

/** A room's name as typed, without its leading `#`s and the spaces around them; may be empty. */
function roomTitle(raw: string): string {
  return raw.replace(/^[#\s]+/, '').trimEnd();
}

function normalizeMemberSlugs(slugs: string[] | undefined): string[] {
  const agents = new Set(listStoredAgents().map((a) => a.slug));
  const out: string[] = [];
  for (const raw of slugs ?? []) {
    const slug = raw.trim();
    if (!slug || !agents.has(slug)) continue;
    if (!out.includes(slug)) out.push(slug);
  }
  return out;
}

export function listHermesChannels(): HermesChannelsListResult {
  try {
    return {
      success: true,
      channels: listStoredChannels(),
      lastOpened: getLastOpened(),
    };
  } catch (err) {
    return {
      success: false,
      channels: [],
      lastOpened: getLastOpened(),
      error: errorText(err),
    };
  }
}

export function setHermesLastOpened(
  payload: HermesSetLastOpenedPayload
): HermesSetLastOpenedResult {
  const kind = payload.kind;
  const id = payload.id?.trim();
  if (!id || (kind !== 'hermes' && kind !== 'dm' && kind !== 'side' && kind !== 'channel')) {
    return { success: false, error: 'Invalid last-opened payload.' };
  }
  // A chat may be open under its runtime id; the landing compares against stored ids.
  const value = { kind, id: kind === 'channel' ? id : storedIdFor(id) };
  setLastOpened(value);
  return { success: true, lastOpened: value };
}

export async function createHermesChannel(
  payload: HermesChannelCreatePayload
): Promise<HermesChannelCreateResult> {
  const title = roomTitle(payload.title);
  if (!title) {
    return { success: false, error: 'Channel name is required.' };
  }
  const baseSlug = channelSlugFromTitle(payload.slug?.trim() || title);
  const slug = uniqueChannelSlug(baseSlug);
  const memberSlugs = normalizeMemberSlugs(payload.memberSlugs);
  const now = new Date().toISOString();
  const channelId = randomUUID();

  let sessionId: string;
  let runtimeId: string;
  try {
    const gateway = getHermesGatewaySession();
    runtimeId = await gateway.createSessionWithSeed({
      title: `#${slug}`,
      // Shared room transcript — do not bind to a single agent profile.
      profile: null,
    });
    // Keep the stored id: a runtime id dies when Hermes restarts ("Session not found").
    sessionId = gateway.storedSessionId(runtimeId);
  } catch (err) {
    return {
      success: false,
      error:
        err instanceof Error
          ? `Could not create channel session: ${err.message}`
          : 'Could not create channel session.',
    };
  }

  const channel: ChannelRecord = {
    id: channelId,
    slug,
    title,
    sessionId,
    memberSlugs,
    projectId: payload.projectId ?? null,
    createdAt: now,
    updatedAt: now,
  };
  upsertStoredChannel(channel);
  for (const key of distinctIds([sessionId, runtimeId])) {
    setSessionChannelId(key, channelId);
    // Channels are not DMs — clear any accidental standing pin for this session.
    setSessionAgentSlug(key, BUILTIN_ASSISTANT_SLUG);
  }
  setLastOpened({ kind: 'channel', id: channelId });

  const thread: HermesChatThreadSummary = {
    id: sessionId,
    title: `#${slug}`,
    updatedAt: now,
    source: 'boundary',
    kind: 'channel',
    channelId,
    channelSlug: slug,
    agentSlug: BUILTIN_ASSISTANT_SLUG,
  };

  return { success: true, channel, thread };
}

/**
 * Changes one agent's membership of a room. `update` returns the new members, the array it was
 * given when nothing changes, or an error.
 */
function changeMembers(
  payload: HermesChannelAddMemberPayload,
  update: (members: string[], agentSlug: string) => string[] | { error: string }
): HermesChannelAddMemberResult {
  const channelId = payload.channelId?.trim();
  const agentSlug = payload.agentSlug?.trim();
  if (!channelId || !agentSlug) return { success: false, error: 'Missing channel or agent.' };
  const channel = getStoredChannel(channelId);
  if (!channel) return { success: false, error: 'Channel not found.' };
  const memberSlugs = update(channel.memberSlugs, agentSlug);
  if ('error' in memberSlugs) return { success: false, error: memberSlugs.error };
  if (memberSlugs === channel.memberSlugs) return { success: true, channel };
  const next: ChannelRecord = { ...channel, memberSlugs, updatedAt: new Date().toISOString() };
  upsertStoredChannel(next);
  return { success: true, channel: next };
}

export function addHermesChannelMember(
  payload: HermesChannelAddMemberPayload
): HermesChannelAddMemberResult {
  return changeMembers(payload, (members, agentSlug) => {
    if (!getStoredAgent(agentSlug)) return { error: 'Agent not found.' };
    return members.includes(agentSlug) ? members : [...members, agentSlug];
  });
}

/** Take an agent out of a room. It can no longer be woken there (0008); the room stays. */
export function removeHermesChannelMember(
  payload: HermesChannelAddMemberPayload
): HermesChannelAddMemberResult {
  return changeMembers(payload, (members, agentSlug) =>
    members.includes(agentSlug) ? members.filter((slug) => slug !== agentSlug) : members
  );
}

/**
 * Rename a room (ADR 0010 §3). The slug is the one given or made from the name, kept
 * unique. Hermes's session is retitled `#slug` too, so other clients and session repair
 * (which matches rooms by that title) still find it; the rail names rooms from the record,
 * so a failed retitle only leaves Hermes's own list behind.
 */
export async function renameHermesChannel(
  payload: HermesChannelRenamePayload
): Promise<HermesChannelRenameResult> {
  const channel = getStoredChannel(payload.channelId?.trim() ?? '');
  if (!channel) {
    return { success: false, error: 'Channel not found.' };
  }
  const title = roomTitle(payload.title ?? '');
  if (!title) {
    return { success: false, error: 'Channel name is required.' };
  }
  const slug = uniqueChannelSlug(
    channelSlugFromTitle(payload.slug?.trim() || title),
    channel.id
  );
  if (title === channel.title && slug === channel.slug) {
    return { success: true, channel };
  }
  const next: ChannelRecord = { ...channel, title, slug, updatedAt: new Date().toISOString() };
  upsertStoredChannel(next);
  if (slug !== channel.slug) {
    try {
      await getHermesGatewaySession().setSessionTitle(next.sessionId, `#${slug}`);
    } catch (err) {
      persistDebugLog('channels', 'room session retitle failed', { channelId: channel.id, ...errorIdentity(err) });
    }
  }
  return { success: true, channel: next };
}

/**
 * Delete a room (ADR 0010 §3). Only Boundary's record goes: every session the room linked
 * becomes an ordinary Hermes chat filed in the room's project, and Hermes keeps its
 * transcript. The room's Mentions go with it, since they are read from stored rooms.
 */
export function deleteHermesChannel(
  payload: HermesChannelDeletePayload
): HermesChannelDeleteResult {
  const channel = getStoredChannel(payload.channelId?.trim() ?? '');
  if (!channel) {
    return { success: false, error: 'Channel not found.' };
  }
  // A room whose project was removed is listed under No project (fileChannels), so file its
  // chats there too rather than under an id the renderer can't show.
  const known = new Set(listStoredHermesProjects().map((p) => p.id));
  const projectId = channel.projectId && known.has(channel.projectId) ? channel.projectId : null;
  const sessionIds = distinctIds([channel.sessionId, ...listSessionsForChannel(channel.id)]);
  for (const id of sessionIds) {
    clearSessionChannelId(id);
    setSessionAgentSlug(id, BUILTIN_ASSISTANT_SLUG);
  }
  setSessionProjectIds(Object.fromEntries(sessionIds.map((id) => [id, projectId])));
  deleteStoredChannel(channel.id);
  const last = getLastOpened();
  if (last?.kind === 'channel' && last.id === channel.id) {
    setLastOpened(null);
  }
  return { success: true, sessionIds, projectId };
}

/**
 * Make channel: a Hermes chat becomes a room's transcript. Only Hermes chats qualify (DMs are
 * one ongoing thread, side chats belong to a personality's profile). The built-in agent
 * starts as a member so the room has someone to @ (ADR 0023 §9).
 */
export function makeChannelFromHermesChat(
  payload: HermesMakeChannelFromChatPayload
): HermesMakeChannelFromChatResult {
  const sessionId = payload.sessionId?.trim();
  const title = roomTitle(payload.title);
  if (!sessionId) {
    return { success: false, error: 'Missing session id.' };
  }
  if (!title) {
    return { success: false, error: 'Channel name is required.' };
  }
  if (getSessionChannelId(sessionId) || getChannelBySessionId(sessionId)) {
    return { success: false, error: 'Session is already a channel.' };
  }
  const owner = getSessionAgentSlug(sessionId) ?? BUILTIN_ASSISTANT_SLUG;
  if (owner !== BUILTIN_ASSISTANT_SLUG) {
    return { success: false, error: 'Only Hermes chats can become channels.' };
  }

  const baseSlug = channelSlugFromTitle(payload.slug?.trim() || title);
  const slug = uniqueChannelSlug(baseSlug);
  const memberSlugs = normalizeMemberSlugs([
    BUILTIN_ASSISTANT_SLUG,
    ...(payload.memberSlugs ?? []),
  ]);
  const now = new Date().toISOString();
  const channelId = randomUUID();
  const channel: ChannelRecord = {
    id: channelId,
    slug,
    title,
    sessionId,
    memberSlugs,
    // The room keeps the chat's project (ADR 0024).
    projectId: getSessionProjectId(sessionId) ?? null,
    createdAt: now,
    updatedAt: now,
  };
  upsertStoredChannel(channel);
  setSessionChannelId(sessionId, channelId);
  setSessionAgentSlug(sessionId, BUILTIN_ASSISTANT_SLUG);
  clearStandingPinsForSession(sessionId);
  setLastOpened({ kind: 'channel', id: channelId });

  return {
    success: true,
    channel,
    thread: {
      id: sessionId,
      title: `#${slug}`,
      updatedAt: now,
      source: 'boundary',
      kind: 'channel',
      channelId,
      channelSlug: slug,
      agentSlug: BUILTIN_ASSISTANT_SLUG,
    },
  };
}

/** The room a session id belongs to, by its record or by any id linked to it. */
export function channelForSession(sessionId: string | null | undefined): ChannelRecord | null {
  if (!sessionId) return null;
  const linked = getSessionChannelId(sessionId);
  return getChannelBySessionId(sessionId) ?? (linked ? getStoredChannel(linked) : null);
}

/**
 * Point a room at `targetId` (a stored Hermes session) and bring along everything Boundary
 * kept under its older ids: posts and who spoke. Older ids stay linked, so a renderer still
 * holding one finds the room.
 */
export function moveChannelSession(channel: ChannelRecord, targetId: string): ChannelRecord {
  const firstPostAt = (id: string) => {
    const at = listChannelPosts(id)[0]?.createdAt;
    return at ? Date.parse(at) : Number.POSITIVE_INFINITY;
  };
  const older = [...new Set([...listSessionsForChannel(channel.id), channel.sessionId])]
    .filter((id) => id && id !== targetId)
    .sort((a, b) => firstPostAt(a) - firstPostAt(b));
  for (const id of older) {
    migrateChannelPosts(id, targetId);
    migrateSessionSpeakers(id, targetId);
  }
  setSessionChannelId(targetId, channel.id);
  setSessionAgentSlug(targetId, BUILTIN_ASSISTANT_SLUG);
  if (channel.sessionId === targetId) return channel;
  const next: ChannelRecord = { ...channel, sessionId: targetId };
  upsertStoredChannel(next);
  return next;
}

/**
 * Repair rooms whose session id Hermes no longer knows. Before this fix a room kept the
 * gateway's runtime id, which dies when Hermes restarts. Each such room moves to its stored
 * session: the gateway's own mapping when it still has one, else the newest unclaimed stored
 * session titled `#slug`. Runs on each chat-list load with Hermes's stored session list.
 */
export function reconcileChannelSessions(
  storedSessions: readonly HermesChatThreadSummary[],
  storedIdOf: (id: string) => string
): number {
  const listed = new Set(storedSessions.map((s) => s.id));
  const channels = listStoredChannels();
  const claimed = new Set(channels.map((c) => c.sessionId).filter((id) => listed.has(id)));
  let moved = 0;
  for (const channel of channels) {
    if (listed.has(channel.sessionId)) continue;
    let target: string | undefined = storedIdOf(channel.sessionId);
    if (!target || !listed.has(target) || claimed.has(target)) {
      target = storedSessions
        .filter((s) => s.title === `#${channel.slug}` && !claimed.has(s.id))
        .sort(newestFirst)[0]?.id;
    }
    if (!target) continue;
    moveChannelSession(channel, target);
    claimed.add(target);
    moved += 1;
  }
  return moved;
}

/** A session that becomes a room stops being any agent's thread, in every scope. */
function clearStandingPinsForSession(sessionId: string): void {
  for (const thread of listAgentThreads(getAgentThreadMaps())) {
    if (thread.id === sessionId) setAgentThreadId(thread.agentSlug, thread.scope, null);
  }
}

/**
 * The plans on gateway user lines, by the post that woke the agent: the latest one made before the
 * line was stored, or the room's latest when the line has no time.
 */
function plansByWakingPost(
  posts: ChannelPostRecord[],
  gatewayMessages: HermesChatMessage[]
): Map<ChannelPostRecord, ProposedPlan[]> {
  const woke = posts.filter((post) => post.delivery === 'woke');
  const plans = new Map<ChannelPostRecord, ProposedPlan[]>();
  for (const { role, plansProposed, timestamp } of gatewayMessages) {
    if (role !== 'user' || !plansProposed?.length) continue;
    const before = woke.findLast((p) => timestamp == null || (toUnixSeconds(p.createdAt) ?? 0) <= timestamp);
    const post = before ?? woke[0];
    if (post) plans.set(post, [...(plans.get(post) ?? []), ...plansProposed]);
  }
  return plans;
}

/**
 * Interleave durable channel posts with gateway assistant turns.
 * Gateway user lines are dropped when a local overlay exists — they are the
 * concatenated wake prompt, not the room's individual posts. A plan on one (its turn had no reply
 * text) goes on the post that woke the agent.
 */
export function mergeChannelTranscript(
  posts: ChannelPostRecord[],
  gatewayMessages: HermesChatMessage[]
): HermesChatMessage[] {
  if (posts.length === 0) return gatewayMessages;

  const assistants = gatewayMessages.filter((m) => m.role === 'assistant');
  const extras = gatewayMessages.filter(
    (m) => m.role !== 'assistant' && m.role !== 'user'
  );
  const out: HermesChatMessage[] = [...extras];
  const plans = plansByWakingPost(posts, gatewayMessages);
  let assistantIndex = 0;

  for (const post of posts) {
    const timestamp = toUnixSeconds(post.createdAt);
    out.push({
      role: 'user',
      content: post.content,
      delivery: post.delivery,
      ...(timestamp != null ? { timestamp } : {}),
      ...(plans.has(post) ? { plansProposed: plans.get(post) } : {}),
    });
    if (post.delivery !== 'woke') continue;
    const n = post.assistantCount;
    if (n == null) continue;
    for (let i = 0; i < n && assistantIndex < assistants.length; i += 1) {
      out.push(assistants[assistantIndex]);
      assistantIndex += 1;
    }
  }

  while (assistantIndex < assistants.length) {
    out.push(assistants[assistantIndex]);
    assistantIndex += 1;
  }
  return out;
}

/** Most backlog tokens one wake prompt carries ahead of the @ message. */
const WAKE_BACKLOG_TOKEN_BUDGET = 8_000;

/** Rough token count (about 4 characters per token); close enough for a budget. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Longest role text a header carries per member; roles are free text and can run long. */
const HEADER_ROLE_MAX_CHARS = 60;

function headerRole(role: string): string {
  const first = role.trim().split(/(?<=[.!?])\s/)[0] ?? '';
  const trimmed = first.replace(/[.!?]$/, '');
  return trimmed.length > HEADER_ROLE_MAX_CHARS
    ? `${trimmed.slice(0, HEADER_ROLE_MAX_CHARS - 1)}…`
    : trimmed;
}

/**
 * One line of turn context telling a woken agent where it is: Hermes only gets a shared
 * session and text, so the room's name, its members and which of them is answering exist
 * only here. `wokenBy` is the agent whose reply @-mentioned this one; the
 * session's earlier replies carry no speaker names, so the line says who spoke last.
 */
export function buildChannelHeader(
  channelSlug: string,
  members: readonly Pick<AgentProfile, 'slug' | 'displayName' | 'handle' | 'role'>[],
  speaker: Pick<AgentProfile, 'displayName' | 'handle'>,
  wokenBy?: Pick<AgentProfile, 'displayName' | 'handle'> | null
): string {
  // Handles without the @: models copy this line's format, and an @handle in a reply wakes
  // that member. The platform hint says to @ a member by the handle given here.
  const name = (a: Pick<AgentProfile, 'displayName' | 'handle'>) => a.handle || a.displayName;
  const roster = members
    .map((m) => {
      const role = headerRole(m.role);
      return role ? `${name(m)} (${role})` : name(m);
    })
    .join(', ');
  const parts = [
    `Boundary channel #${channelSlug}`,
    `members by handle: the user${roster ? `, ${roster}` : ''}`,
    `you are ${name(speaker)}`,
    ...(wokenBy ? [`the last reply was from ${name(wokenBy)}`] : []),
  ];
  return `[${parts.join(' · ')}]`;
}

/** Most of an agent's SOUL.md a room turn carries, well under CLIENT_CONTEXT_MAX_CHARS. */
export const ROOM_SOUL_MAX_CHARS = 8_000;

/**
 * Turn context that gives a room member its own SOUL.md. Room turns run on the default
 * profile, whose system prompt holds the built-in agent's soul, so a member's own soul
 * reaches the model only here. `soul` is null when it was sent to this session already.
 */
export function buildMemberSoulContext(
  speaker: Pick<AgentProfile, 'displayName' | 'handle'>,
  soul: string | null
): string {
  const at = `@${speaker.handle || speaker.displayName}`;
  if (!soul) {
    return `Answer as ${at}, following ${at}'s SOUL.md given earlier in this channel.`;
  }
  const body =
    soul.length > ROOM_SOUL_MAX_CHARS ? `${soul.slice(0, ROOM_SOUL_MAX_CHARS - 1)}…` : soul;
  return [
    `Answer as ${at}. ${at}'s SOUL.md follows. For ${at}'s turns in this channel it replaces ` +
      'the persona in your system prompt; tools and safety rules stay as they are.',
    body,
  ].join('\n\n');
}

/**
 * Turn context for the orchestrator in a room. Its SOUL.md tells it to work through the
 * kanban tools, but room turns run on the default profile, which has no kanban toolset
 * (change request 0011), so without this it may claim tasks it never filed.
 */
export function buildOrchestratorRoomNote(
  speaker: Pick<AgentProfile, 'displayName' | 'handle'>
): string {
  const at = `@${speaker.handle || speaker.displayName}`;
  return (
    `The kanban tools (kanban_create, kanban_list and the rest) aren't available to ${at} in ` +
    "channels. Don't say you created, updated or checked a task here. When the user wants work " +
    `on the board, ask them to message ${at} in its direct chat, where the tools are available.`
  );
}

/**
 * Build the prompt that wakes a room's agents: the unread posts since the last wake, then
 * the @ message. The @ message always goes in whole. Posts fill the budget newest first and
 * are never cut mid-post; older ones that don't fit are left out with a note saying how many.
 */
export function buildChannelWakePrompt(
  unreadPosts: readonly Pick<ChannelPostRecord, 'content'>[],
  userText: string,
  budgetTokens: number = WAKE_BACKLOG_TOKEN_BUDGET
): string {
  const kept: string[] = [];
  let used = 0;
  for (let i = unreadPosts.length - 1; i >= 0; i -= 1) {
    const cost = estimateTokens(unreadPosts[i].content);
    if (used + cost > budgetTokens) break;
    kept.unshift(unreadPosts[i].content);
    used += cost;
  }
  const omitted = unreadPosts.length - kept.length;
  const parts = [
    ...(omitted > 0
      ? [`[${omitted} earlier room post${omitted === 1 ? '' : 's'} omitted to fit the context budget]`]
      : []),
    ...kept,
    userText,
  ];
  return parts.join('\n\n');
}
