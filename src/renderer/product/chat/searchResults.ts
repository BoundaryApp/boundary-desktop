import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { newestFirst } from '../../../shared/utils/sort';
import { conversationTitle } from './conversationKinds';
import { isFiled } from './projectMove';

// The search palette's lists (ADR 0084 §8, quiet start spec decision 17).

/** Conversations the palette lists before anything is typed. */
const RECENT_SHOWN = 5;
/** Conversations a scope shows for a query. */
export const CONVERSATIONS_PER_SCOPE = 6;
/** Files a project shows for a query. */
export const FILES_PER_SCOPE = 4;

/** The scope's name: Home or the project's. */
export function scopeName(projectId: string | null, projects: readonly HermesProjectRecord[]): string {
  if (projectId === null) return 'Home';
  return projects.find((p) => p.id === projectId)?.name ?? 'Home';
}

/**
 * The order scopes are listed in for a query: the one shown first, then Home, then the
 * projects in the switcher's order.
 */
export function scopeOrder(
  projects: readonly HermesProjectRecord[],
  currentId: string | null
): Array<string | null> {
  const all: Array<string | null> = [null, ...projects.map((p) => p.id)];
  return [currentId, ...all.filter((id) => id !== currentId)].filter(
    (id) => id === null || projects.some((p) => p.id === id)
  );
}

/** The newest conversations in every scope, for the palette before typing. */
export function recentConversations(
  threads: readonly HermesChatThreadSummary[],
  limit = RECENT_SHOWN
): HermesChatThreadSummary[] {
  return threads
    .filter((t) => !t.failed)
    .sort(newestFirst)
    .slice(0, limit);
}

function contains(text: string | null | undefined, needle: string): boolean {
  return Boolean(text) && text!.toLowerCase().includes(needle);
}

/**
 * Filed conversations (chats, channels, side chats) whose title contains the query, newest
 * first. DMs are found through their agent instead.
 */
export function matchConversations(
  threads: readonly HermesChatThreadSummary[],
  agents: readonly AgentProfile[],
  query: string
): HermesChatThreadSummary[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return threads
    .filter((t) => isFiled(t) && !t.failed)
    .filter(
      (t) =>
        contains(conversationTitle(t, agents), needle) ||
        contains(t.title, needle) ||
        contains(t.channelSlug, needle)
    )
    .sort(newestFirst);
}

/** Agents other than the built-in one whose name, handle or role contains the query. */
export function matchAgents(agents: readonly AgentProfile[], query: string): AgentProfile[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return agents.filter(
    (a) =>
      !a.builtIn &&
      (contains(a.displayName, needle) || contains(a.handle, needle) || contains(a.role, needle))
  );
}

/** The pages Go to opens in the chat area. */
export type GoToPage = 'all-chats' | 'mentions' | 'tasks';

export const GO_TO: ReadonlyArray<{ page: GoToPage; label: string; line: string }> = [
  { page: 'all-chats', label: 'All chats', line: 'Every chat in every scope, with filters' },
  { page: 'mentions', label: 'Mentions', line: 'Every time you @-mentioned an agent in a channel' },
  { page: 'tasks', label: 'Tasks', line: 'What agents are working on' },
];

/** Go to's pages whose name contains the query; all of them with none. */
export function matchGoTo(query: string, pages: readonly GoToPage[]): GoToPage[] {
  const needle = query.trim().toLowerCase();
  return GO_TO.filter(
    (entry) => pages.includes(entry.page) && (!needle || entry.label.toLowerCase().includes(needle))
  ).map((entry) => entry.page);
}

/** Splits `text` around the query's first match, for drawing it marked. */
export function splitMatch(text: string, query: string): [string, string, string] | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const at = text.toLowerCase().indexOf(needle);
  if (at < 0) return null;
  return [text.slice(0, at), text.slice(at, at + needle.length), text.slice(at + needle.length)];
}
