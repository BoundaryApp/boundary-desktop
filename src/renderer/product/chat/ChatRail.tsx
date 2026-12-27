import React from 'react';
import { Button } from '../../components/ui/button';
import { type HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import { type AgentProfile } from '../../../shared/types/hermesAgentTypes';
import { type ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import { type HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { builtinAgentName } from '../../../shared/hermesAgentIdentity';
import { RailChatRow } from './RailChatRow';
import { findRunningTurn, useRunningTurns } from './runningTurns';
import { WorkingNow } from './WorkingNow';
import { PlacedCallBar } from '../circles';
import type { CenterMode } from './centerMode';
import { formatShortcut } from '../../../shared/appCommands';
import { isMacPlatform } from '../useAppShortcuts';

function SectAddIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M7 2.75v8.5M2.75 7h8.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Hermes chats listed inline under the Hermes section; the rest live in All chats. */
export const RAIL_HERMES_LIMIT = 5;

/** The rail's conversations in order, for ⌘[ / ⌘] (Hermes rows, channels, then DMs). */
export function railOrder(input: {
  hermesChats: HermesChatThreadSummary[];
  channels: ChannelRecord[];
  personalities: AgentProfile[];
  standingDmByAgent: Record<string, string | null>;
}): string[] {
  return [
    ...input.hermesChats.slice(0, RAIL_HERMES_LIMIT).map((t) => t.id),
    ...input.channels.map((c) => c.sessionId),
    ...input.personalities
      .map((a) => input.standingDmByAgent[a.slug])
      .filter((id): id is string => Boolean(id)),
  ];
}

export interface ChatRailProps {
  projects: HermesProjectRecord[];
  activeProjectId: string | null;

  centerMode: CenterMode;
  /** The kanban task open in the center pane, when centerMode is `task`. */
  activeTaskId?: string | null;
  onOpenTask: (taskId: string) => void;
  /** All chats filtered to the rail's project's Hermes chats (0024); Go to has the rest. */
  onOpenAllChats: (filter?: 'hermes') => void;

  agents: AgentProfile[];
  activeThreadId: string | null;
  sameChat: (a: string | null | undefined, b: string | null | undefined) => boolean;
  loadingThreads: boolean;

  /** Hermes chats in the rail's project, newest first. */
  hermesChats: HermesChatThreadSummary[];
  onOpenThread: (id: string) => void;
  onNewHermesChat: () => void;

  error: string | null;
  /**
   * A project's panel (ADR 0084 §2): its Chats, Files and Folders in place of the built-in
   * agent's section, and its model footer under the list.
   */
  projectPanel?: { body: React.ReactNode; foot: React.ReactNode } | null;
  /** The top row: the scope header and the left panel's pin or hide button (ADR 0084 §1–2). */
  head?: React.ReactNode;
}

/**
 * The Workbench left rail: under the scope header (Home or a project, ADR 0084 §2), the scope's
 * chats with the main agent. All chats, Mentions and Tasks are reached from search's Go to
 * (§8). Agents, channels and side chats are in the right panel's Who's here
 * (ADR 0084 §3).
 */
export const ChatRail: React.FC<ChatRailProps> = ({
  projects,
  activeProjectId,
  centerMode,
  activeTaskId = null,
  onOpenTask,
  onOpenAllChats,
  agents,
  activeThreadId,
  sameChat,
  loadingThreads,
  hermesChats,
  onOpenThread,
  onNewHermesChat,
  error,
  projectPanel = null,
  head,
}) => {
  const hermesName = builtinAgentName(agents);
  const newChatKeys = formatShortcut('new-chat', isMacPlatform());
  const inConversation = centerMode === 'conversation';
  const shownProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const shownName = shownProject?.name ?? 'Home';
  const runningTurns = useRunningTurns();
  const turnOf = (chatId: string | null | undefined) => findRunningTurn(runningTurns, chatId, sameChat);
  return (
    <aside className="wb-left">
      {head ?? <div className="wb-titlebar-spacer" aria-hidden="true" />}
      <div className="wb-nav-scroll">
        <div className="min-h-0 flex-1 overflow-y-auto pb-2">
          <WorkingNow
            agents={agents}
            activeTaskId={centerMode === 'task' ? activeTaskId : null}
            onOpenTask={onOpenTask}
          />

          {projectPanel ? projectPanel.body : (
          <>
          <div className="wb-sect">
            <span className="wb-sect-name">
              <span className="wb-sect-label">Chats</span>
              <span className="wb-sect-kbd">{newChatKeys}</span>
            </span>
            <Button
              type="button"
              variant="quiet"
              size="icon-sm"
              title={`New ${hermesName} chat (${newChatKeys})`}
              aria-label={`New ${hermesName} chat`}
              onClick={onNewHermesChat}
            >
              <SectAddIcon />
            </Button>
          </div>
          {hermesChats.length === 0 && !loadingThreads ? (
            <p className="wb-rail-empty">
              <button type="button" onClick={onNewHermesChat}>
                {projects.length > 0
                  ? `Start a chat in ${shownName}`
                  : `Start a chat with ${hermesName}`}
              </button>{' '}
              · {newChatKeys}
            </p>
          ) : (
            hermesChats.slice(0, RAIL_HERMES_LIMIT).map((thread) => (
              <RailChatRow
                key={thread.id}
                thread={thread}
                agents={agents}
                on={inConversation && sameChat(thread.id, activeThreadId)}
                turn={turnOf(thread.id)}
                onOpen={onOpenThread}
              />
            ))
          )}
          {hermesChats.length > 0 ? (
            <button
              type="button"
              className="wb-link-row is-tight"
              title={projects.length > 0 ? `All chats in ${shownName}` : undefined}
              onClick={() => onOpenAllChats('hermes')}
            >
              {projects.length > 0 ? `All chats in ${shownName}…` : `All ${hermesName} chats…`}
            </button>
          ) : null}

          </>
          )}
        </div>
      </div>
      {projectPanel?.foot}
      {error && <div className="wb-error">{error}</div>}
      <PlacedCallBar />
    </aside>
  );
};
