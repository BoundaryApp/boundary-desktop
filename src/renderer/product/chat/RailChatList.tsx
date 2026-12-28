import React from 'react';
import { builtinAgentName } from '../../../shared/hermesAgentIdentity';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import { RailChatRow } from './RailChatRow';
import { findRunningTurn, useRunningTurns } from './runningTurns';

/** Chats listed inline in the left panel; the rest live in All chats. */
export const RAIL_HERMES_LIMIT = 5;

/**
 * The scope's newest chats with the built-in agent and the link to all of them, for the rail and
 * a project's panel. Each draws its own section header and its own line for no chats.
 */
export const RailChatList: React.FC<{
  /** Newest first. */
  chats: readonly HermesChatThreadSummary[];
  agents: readonly AgentProfile[];
  /** The open conversation, or null when the chat area shows something else. */
  openChatId: string | null;
  sameChat: (a: string | null | undefined, b: string | null | undefined) => boolean;
  /** The project or Home the link names; null names the built-in agent instead. */
  scopeName: string | null;
  onOpenThread: (id: string) => void;
  onOpenAllChats: () => void;
}> = ({ chats, agents, openChatId, sameChat, scopeName, onOpenThread, onOpenAllChats }) => {
  const runningTurns = useRunningTurns();
  if (chats.length === 0) return null;
  return (
    <>
      {chats.slice(0, RAIL_HERMES_LIMIT).map((thread) => (
        <RailChatRow
          key={thread.id}
          thread={thread}
          agents={agents}
          on={openChatId !== null && sameChat(thread.id, openChatId)}
          turn={findRunningTurn(runningTurns, thread.id, sameChat)}
          onOpen={onOpenThread}
        />
      ))}
      <button
        type="button"
        className="wb-link-row is-tight"
        title={scopeName === null ? undefined : `All chats in ${scopeName}`}
        onClick={onOpenAllChats}
      >
        {scopeName === null ? `All ${builtinAgentName(agents)} chats…` : `All chats in ${scopeName}…`}
      </button>
    </>
  );
};
