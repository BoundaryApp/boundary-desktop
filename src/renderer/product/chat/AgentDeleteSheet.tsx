import React from 'react';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import { Sheet, SheetConfirmActions } from '@boundaryapp/ui/sheet';
import { useAssistantStackStatus, useAssistantStackStatusLoaded } from '../assistantStack';

interface AgentDeleteSheetProps {
  agent: AgentProfile;
  /** Channels the agent is a member of. */
  channelCount: number;
  /** Projects it is in, Home not counted. */
  projectCount: number;
  /** Whether deleting it stops a reply: its own, or any in a channel it is in. */
  replyRunning: boolean;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onDelete: () => void;
}

const counted = (n: number, noun: string) => (n === 1 ? `1 ${noun}` : `${n} ${noun}s`);

/** Deletes an agent and everything Hermes keeps for it (ADR 0088). */
export const AgentDeleteSheet: React.FC<AgentDeleteSheetProps> = ({
  agent,
  channelCount,
  projectCount,
  replyRunning,
  busy,
  error,
  onCancel,
  onDelete,
}) => {
  const status = useAssistantStackStatus();
  const statusLoaded = useAssistantStackStatusLoaded();
  const stackDown = statusLoaded && !status?.ready;
  const name = agent.displayName;
  const leaves = [
    channelCount > 0 ? counted(channelCount, 'channel') : null,
    projectCount > 0 ? counted(projectCount, 'project') : null,
  ].filter(Boolean);

  return (
    <Sheet
      open
      onClose={onCancel}
      busy={busy}
      titleId="wb-delete-agent-title"
      title={`Delete ${name}`}
      error={error}
      actions={
        <SheetConfirmActions
          busy={busy}
          onCancel={onCancel}
          confirmLabel={busy ? 'Deleting…' : 'Delete agent'}
          confirmDisabled={stackDown}
          tone="danger"
          onConfirm={onDelete}
        />
      }
    >
      <p className="wb-sheet-lede">
        {name}’s conversations, memory, skills, scheduled jobs and saved sign-ins are deleted. This can’t be
        undone.
      </p>
      {leaves.length > 0 ? (
        <p className="wb-sheet-lede">
          {`${name} leaves ${leaves.join(' and ')}.`}
          {channelCount > 0 ? ` What ${name} wrote in channels stays.` : null}
        </p>
      ) : null}
      {replyRunning ? <p className="wb-sheet-lede">A reply in progress will be stopped.</p> : null}
      {stackDown ? <p className="wb-sheet-lede">The agent stack has to be running.</p> : null}
    </Sheet>
  );
};
