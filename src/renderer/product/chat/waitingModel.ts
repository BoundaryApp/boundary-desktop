import type { HermesChatClarifyRequestEvent, HermesChatThreadSummary, HermesRunningTurn } from '../../../shared/types/hermesChat';
import { agentThreadFor } from '../../../shared/agentThreads';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord, HermesMentionRecord } from '../../../shared/types/hermesChannelTypes';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import type { KanbanTaskSummary } from '../../../shared/types/hermesKanban';
import { taskNeedsYou } from '../../../shared/kanbanTaskState';
import { builtinAgent } from '../../../shared/hermesAgentIdentity';
import { identitySameChat, type SameChat } from './chatIdentity';
import { conversationScope } from './conversationScope';
import { taskInProject } from './kanbanActivity';

// Waiting marks (quiet start decision 14, ADR 0084 §9). Each item comes from a count Boundary
// already keeps: a clarify question waiting for its answers, a board task that needs the user,
// or an unseen reply to the user's @-mention. Each is placed on the row that holds it and in
// the scope that row is listed in.

export type WaitingKind = 'clarify' | 'task' | 'mention';

/** The row an item is marked on: a conversation (a chat, side chat or channel) or an agent. */
export type WaitingRow = { type: 'chat'; id: string } | { type: 'channel'; id: string } | { type: 'agent'; slug: string };

/** A scope: a project id, null for Home, or `every` for an agent row, which every scope lists. */
export type WaitingScope = string | null | 'every';

export interface WaitingItem {
  /** Stable across refreshes: the kind and the source's id. */
  key: string;
  kind: WaitingKind;
  row: WaitingRow;
  scope: WaitingScope;
  /** Who asked, by display name. */
  who: string;
  /** The row's line, e.g. "Ada asked you: which logo?". */
  line: string;
}

export interface WaitingInput {
  clarify: readonly HermesChatClarifyRequestEvent[];
  tasks: readonly KanbanTaskSummary[];
  /** Mentions with a reply the Mentions count still counts (`mentionCounted`). */
  mentions: readonly HermesMentionRecord[];
  threads: readonly HermesChatThreadSummary[];
  channels: readonly ChannelRecord[];
  agents: readonly AgentProfile[];
  standingDmByAgent: Record<string, string | null>;
  /** Each agent's thread in a project (quiet start decision 9). */
  projectThreadsByAgent?: Record<string, Record<string, string | null>>;
  projects: readonly HermesProjectRecord[];
  /** Turns running now, to name the agent a clarify question came from. */
  runningTurns?: readonly HermesRunningTurn[];
  sameChat?: SameChat;
}

/** The Mentions count's rule (`useChatLists`): unseen, replied, and newer than the last visit. */
export function mentionCounted(mention: HermesMentionRecord, markedAt: number): boolean {
  return Boolean(mention.unseen && mention.reply && Date.parse(mention.reply.at) > markedAt);
}

const ORDER: Record<WaitingKind, number> = { clarify: 0, task: 1, mention: 2 };

/**
 * Every waiting item that can be placed, clarify questions first, then tasks, then mention
 * replies. An item whose conversation, channel or agent isn't listed is left out: it has no row.
 */
export function waitingItems(input: WaitingInput): WaitingItem[] {
  const sameChat = input.sameChat ?? identitySameChat;
  const { agents, channels, threads } = input;
  const threadMaps = { standingDmByAgent: input.standingDmByAgent, projectThreadsByAgent: input.projectThreadsByAgent };
  const main = builtinAgent(agents);

  const agentBySlug = (slug: string | null | undefined): AgentProfile | null => {
    if (!slug) return null;
    if (slug === 'default') return main;
    return agents.find((a) => a.slug === slug) ?? null;
  };
  const nameOf = (slug: string | null | undefined): string | null => agentBySlug(slug)?.displayName ?? null;

  /** The row and scope of a conversation, by any id the renderer may hold for it. */
  const place = (sessionId: string): { row: WaitingRow; scope: WaitingScope; agentSlug: string | null; channel: ChannelRecord | null } | null => {
    const channel = channels.find((c) => sameChat(c.sessionId, sessionId));
    if (channel) return { row: { type: 'channel', id: channel.id }, scope: channel.projectId ?? null, agentSlug: null, channel };
    // An agent's thread is marked on its row in the thread's own scope (quiet start decision 9).
    const agentThread = agentThreadFor(threadMaps, sessionId, sameChat);
    if (agentThread && agentBySlug(agentThread.agentSlug)) {
      const dmAgent = agentThread.agentSlug;
      return { row: { type: 'agent', slug: dmAgent }, scope: agentThread.scope, agentSlug: dmAgent, channel: null };
    }
    const thread = threads.find((t) => sameChat(t.id, sessionId));
    if (!thread) return null;
    if (thread.kind === 'channel') {
      const owner = channels.find((c) => c.id === thread.channelId);
      return owner
        ? { row: { type: 'channel', id: owner.id }, scope: owner.projectId ?? null, agentSlug: null, channel: owner }
        : null;
    }
    if (thread.kind === 'dm') {
      const slug = thread.agentSlug ?? null;
      // Listed without a scope (a snapshot from before per-scope threads): every scope.
      const scope = thread.agentScope === undefined ? 'every' : thread.agentScope;
      return slug && agentBySlug(slug) ? { row: { type: 'agent', slug }, scope, agentSlug: slug, channel: null } : null;
    }
    const scope = conversationScope(thread, { ...threadMaps, threads, sameChat }) ?? null;
    return { row: { type: 'chat', id: thread.id }, scope, agentSlug: thread.agentSlug ?? null, channel: null };
  };

  const items: WaitingItem[] = [];

  for (const request of input.clarify) {
    const at = place(request.sessionId);
    if (!at) continue;
    const turn = input.runningTurns?.find((t) => t.sessionIds.some((id) => sameChat(id, request.sessionId)));
    const solo = at.channel?.memberSlugs.length === 1 ? at.channel.memberSlugs[0] : null;
    const who = nameOf(turn?.agentSlug) ?? nameOf(at.agentSlug) ?? nameOf(solo) ?? (at.channel ? 'An agent' : main.displayName);
    const question = request.questions[0]?.question?.trim();
    items.push({
      key: `clarify:${request.rpcRequestId}`,
      kind: 'clarify',
      row: at.row,
      scope: at.scope,
      who,
      line: question ? `${who} asked you: ${question}` : `${who} asked you a question`,
    });
  }

  for (const task of input.tasks) {
    if (!taskNeedsYou(task)) continue;
    const who = nameOf(task.assignee) ?? 'An agent';
    const line = `${who} needs you: ${task.title}`;
    const at = task.createdBySession ? place(task.createdBySession) : null;
    if (at) {
      items.push({ key: `task:${task.id}`, kind: 'task', row: at.row, scope: at.scope, who, line });
      continue;
    }
    // Not filed from a listed conversation: on the assignee's row, in the task's project if its
    // workspace is in one, else wherever the agent is listed.
    const agent = agentBySlug(task.assignee);
    if (!agent) continue;
    const project = input.projects.find((p) => taskInProject(task, p));
    items.push({
      key: `task:${task.id}`,
      kind: 'task',
      row: { type: 'agent', slug: agent.slug },
      scope: project ? project.id : 'every',
      who,
      line,
    });
  }

  for (const mention of input.mentions) {
    const channel = channels.find((c) => c.id === mention.channelId);
    if (!channel) continue;
    const who = nameOf(mention.agentSlug) ?? mention.agentSlug;
    items.push({
      key: `mention:${mention.id}`,
      kind: 'mention',
      row: { type: 'channel', id: channel.id },
      scope: channel.projectId ?? null,
      who,
      line: `${who} replied to your @-mention`,
    });
  }

  return items.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
}

/** Whether an item is in `scope` (a project id or null for Home). */
function inScope(item: WaitingItem, scope: string | null): boolean {
  return item.scope === 'every' || item.scope === scope;
}

export function rowKey(row: WaitingRow): string {
  return row.type === 'agent' ? `agent:${row.slug}` : `${row.type}:${row.id}`;
}

/** What one scope's screen needs: items by row, the count here, and other scopes that wait. */
export interface ScopeWaiting {
  /** Items in this scope, by `rowKey`, most urgent first. */
  byRow: Map<string, WaitingItem[]>;
  /** Waiting items in this scope, for the right panel's button while it is hidden. */
  here: number;
  /** Other scopes with something waiting (a project id, or null for Home), each with its items. */
  elsewhere: Map<string | null, WaitingItem[]>;
}

export function scopeWaiting(items: readonly WaitingItem[], scope: string | null): ScopeWaiting {
  const byRow = new Map<string, WaitingItem[]>();
  const elsewhere = new Map<string | null, WaitingItem[]>();
  let here = 0;
  for (const item of items) {
    if (inScope(item, scope)) {
      here += 1;
      const key = rowKey(item.row);
      byRow.set(key, [...(byRow.get(key) ?? []), item]);
    } else if (item.scope !== 'every') {
      elsewhere.set(item.scope, [...(elsewhere.get(item.scope) ?? []), item]);
    }
  }
  return { byRow, here, elsewhere };
}

/** What a scope's switcher row says waits there: the first item's line, and how many more. */
export function elsewhereLine(items: readonly WaitingItem[]): string {
  const [first, ...rest] = items;
  if (!first) return '';
  return rest.length > 0 ? `${first.line} · ${rest.length} more` : first.line;
}
