import React from 'react';
import { HeldRow } from './HeldRow';
import { builtinAgentName } from '../../../shared/hermesAgentIdentity';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import { hermesSessionSourceLabel } from '../../../shared/types/hermesSessionSource';
import { conversationTitle } from './conversationKinds';
import { ConversationMark } from './ConversationMark';
import { WaitingDot, WaitingLine, useWaiting } from './waitingMarks';
import { rowKey } from './waitingModel';
import { RunningTurnDot } from './WorkingDot';

/** One of the built-in agent's chats, as `RailChatList` lists it. */
export const RailChatRow: React.FC<{
  thread: HermesChatThreadSummary;
  agents: readonly AgentProfile[];
  /** The open chat. */
  on: boolean;
  turn: React.ComponentProps<typeof RunningTurnDot>['turn'];
  onOpen: (id: string) => void;
}> = ({ thread, agents, on, turn, onOpen }) => {
  const waits = useWaiting().byRow.get(rowKey({ type: 'chat', id: thread.id })) ?? [];
  const source = hermesSessionSourceLabel(thread.source);
  const name = conversationTitle(thread, agents);
  const title = (
    <span className="wb-row-title" title={name}>
      {name}
    </span>
  );
  return (
    <HeldRow turn={turn} name={name}>
      {(held) => (
        <button
          {...held}
          type="button"
          data-row-chat={thread.id}
          className={`wb-row has-mark${on ? ' is-on' : ''}`}
          onClick={() => onOpen(thread.id)}
        >
          <ConversationMark kind="hermes" />
          {waits.length > 0 ? (
            <span className="wb-wait-copy">
              {title}
              <WaitingLine items={waits} />
            </span>
          ) : (
            title
          )}
          {source && source !== 'App' ? <span className="wb-source">{source}</span> : null}
          <RunningTurnDot marked turn={turn} label={`${builtinAgentName(agents)} is working`} />
          {waits.length > 0 ? <WaitingDot /> : null}
        </button>
      )}
    </HeldRow>
  );
};
