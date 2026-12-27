import React, { createContext, useContext, useMemo } from 'react';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord, HermesMentionRecord } from '../../../shared/types/hermesChannelTypes';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import type { SameChat } from './chatIdentity';
import { useKanbanSnapshot } from './kanbanActivity';
import { usePendingClarify } from './pendingClarify';
import { useRunningTurns } from './runningTurns';
import { scopeWaiting, waitingItems, type ScopeWaiting, type WaitingItem } from './waitingModel';
import './waiting.css';

const EMPTY: ScopeWaiting = { byRow: new Map(), here: 0, elsewhere: new Map() };

const WaitingContext = createContext<ScopeWaiting>(EMPTY);

export const WaitingProvider = WaitingContext.Provider;

/** The current scope's waiting items; nothing outside the chat screen. */
export function useWaiting(): ScopeWaiting {
  return useContext(WaitingContext);
}

/**
 * The chat screen's waiting marks for `scope` (quiet start decision 14): the agent's open
 * questions, board tasks that need the user and the mention replies the Mentions count counts.
 */
export function useScopeWaiting(input: {
  scope: string | null;
  mentions: readonly HermesMentionRecord[];
  threads: readonly HermesChatThreadSummary[];
  channels: readonly ChannelRecord[];
  agents: readonly AgentProfile[];
  standingDmByAgent: Record<string, string | null>;
  projectThreadsByAgent?: Record<string, Record<string, string | null>>;
  projects: readonly HermesProjectRecord[];
  sameChat: SameChat;
}): ScopeWaiting {
  const clarify = usePendingClarify();
  const kanban = useKanbanSnapshot();
  const runningTurns = useRunningTurns();
  const { scope, mentions, threads, channels, agents, standingDmByAgent, projectThreadsByAgent, projects, sameChat } =
    input;
  return useMemo(
    () =>
      scopeWaiting(
        waitingItems({
          clarify,
          tasks: kanban.available ? kanban.tasks : [],
          mentions,
          threads,
          channels,
          agents,
          standingDmByAgent,
          projectThreadsByAgent,
          projects,
          runningTurns,
          sameChat,
        }),
        scope
      ),
    [
      clarify,
      kanban,
      mentions,
      threads,
      channels,
      agents,
      standingDmByAgent,
      projectThreadsByAgent,
      projects,
      runningTurns,
      sameChat,
      scope,
    ]
  );
}

/** The dot at a row's right edge, or on the switcher and the chip. */
export const WaitingDot: React.FC<{ small?: boolean }> = ({ small }) => (
  <span className={`wb-wait-dot${small ? ' is-sm' : ''}`} aria-hidden="true" />
);

/** The row's line saying who asked: the most urgent item's, and how many more. */
export const WaitingLine: React.FC<{ items: readonly WaitingItem[] }> = ({ items }) => {
  const [first, ...rest] = items;
  if (!first) return null;
  const text = rest.length > 0 ? `${first.line} · ${rest.length} more` : first.line;
  return (
    <span className="wb-wait-line" title={items.map((item) => item.line).join('\n')}>
      {text}
    </span>
  );
};
