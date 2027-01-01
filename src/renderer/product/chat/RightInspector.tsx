import React from 'react';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import { FilePreview, type FilePreviewProps } from './FilePreview';
import { RoomPane } from './InspectorRoomPane';
import { AgentPane } from './InspectorAgentPane';
import { WritingCheckPane, type CheckedFile, type WritingCheckRequest } from './WritingCheckPane';
import type { WaitingItem } from './waitingModel';
import { Button } from '@boundaryapp/ui/button';

/** Details with what they show looked up, ready to draw. */
export type ShownDetails =
  | { kind: 'channel'; channel: ChannelRecord; waiting: readonly WaitingItem[] }
  | {
      kind: 'agent';
      agent: AgentProfile;
      /** The scopes the agent is in: Home and its projects (quiet start decision 10). */
      scopes: string[];
      /** Message: its thread for this scope. */
      onMessage: () => void;
      /** Takes it out of this project only; absent at Home and for the main agent. */
      onRemove?: () => void;
      /** The project Remove takes it out of. */
      scopeName: string;
      /** Opens the delete sheet; absent for the built-in agent and the orchestrator. */
      onDelete?: () => void;
    }
  | { kind: 'check'; check: WritingCheckRequest }
  | { kind: 'file'; preview: Omit<FilePreviewProps, 'onBack'> };

interface RightInspectorProps {
  /** The Who's here list (quiet start decision 7), shown when no details are open. */
  whosHere: React.ReactNode;
  /** Details shown in place of the list (decisions 10 and 11); null shows the list. */
  details: ShownDetails | null;
  /** **‹ Who's here**. */
  onBack: () => void;
  agents: AgentProfile[];
  /** Channel details: membership (ADR 0008); Hermes is an ordinary member (ADR 0023 §9). */
  onAddMember?: (channelId: string, agentSlug: string) => void;
  onRemoveMember?: (channelId: string, agentSlug: string) => void;
  onRenameChannel?: (channel: ChannelRecord) => void;
  onDeleteChannel?: (channel: ChannelRecord) => void;
  /** Agent details. */
  onAddToChannel: (agent: AgentProfile) => void;
  /** Edit a personality (ADR 0010 §4). */
  onEditAgent?: (agent: AgentProfile) => void;
  /** Edit any agent's whole soul (ADR 0075 §4). */
  onEditSoul?: (agent: AgentProfile) => void;
  /** Changes after a soul is saved, so agent details' excerpt reloads. */
  soulSeq?: number;
  onShowCheckedReply?: (messageId: string) => void;
  onRecheckFile?: (file: CheckedFile) => void;
  /** Hide details, at the end of the header (ADR 0069 §1). */
  onClose?: () => void;
  /** Below 1280px the panel covers the center pane instead of sitting beside it (§5). */
  overlay?: boolean;
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

/**
 * The right panel (ADR 0084 §3–5): Who's here, or one row's details in its place with
 * **‹ Who's here** to return. What it shows is the user's choice and doesn't follow the open
 * conversation.
 */
export const RightInspector: React.FC<RightInspectorProps> = ({
  whosHere,
  details,
  onBack,
  agents,
  onAddMember,
  onRemoveMember,
  onRenameChannel,
  onDeleteChannel,
  onAddToChannel,
  onEditAgent,
  onEditSoul,
  soulSeq,
  onShowCheckedReply,
  onRecheckFile,
  onClose,
  overlay = false,
}) => (
  <aside className={`wb-right${overlay ? ' is-overlay' : ''}`} aria-label="Details">
    <header className="wb-insp-head">
      {details ? (
        <button type="button" className="wb-insp-back" onClick={onBack}>
          {"‹ Who's here"}
        </button>
      ) : (
        <h2 className="wb-insp-title">{"Who's here"}</h2>
      )}
      {onClose ? (
        <Button
          variant="quiet"
          size="icon-sm"
          type="button"
          className="wb-insp-close"
          aria-label="Hide details"
          title="Hide details"
          onClick={onClose}
        >
          <CloseIcon />
        </Button>
      ) : null}
    </header>

    {details === null ? whosHere : null}

    {details?.kind === 'channel' ? (
      <RoomPane
        channel={details.channel}
        agents={agents}
        waiting={details.waiting}
        onAddMember={onAddMember ? (slug) => onAddMember(details.channel.id, slug) : undefined}
        onRemoveMember={onRemoveMember ? (slug) => onRemoveMember(details.channel.id, slug) : undefined}
        onRename={onRenameChannel ? () => onRenameChannel(details.channel) : undefined}
        onDelete={onDeleteChannel ? () => onDeleteChannel(details.channel) : undefined}
      />
    ) : null}

    {details?.kind === 'agent' ? (
      <AgentPane
        agent={details.agent}
        scopes={details.scopes}
        onMessage={details.onMessage}
        onRemove={details.onRemove}
        scopeName={details.scopeName}
        onDelete={details.onDelete}
        onAddToChannel={() => onAddToChannel(details.agent)}
        onEdit={onEditAgent && !details.agent.builtIn ? () => onEditAgent(details.agent) : undefined}
        onEditSoul={onEditSoul ? () => onEditSoul(details.agent) : undefined}
        soulSeq={soulSeq}
      />
    ) : null}

    {details?.kind === 'check' ? (
      <WritingCheckPane
        check={details.check}
        onShowReply={(messageId) => onShowCheckedReply?.(messageId)}
        onRecheckFile={(file) => onRecheckFile?.(file)}
      />
    ) : null}

    {details?.kind === 'file' ? (
      <div className="wb-insp-pane">
        <FilePreview {...details.preview} onBack={onBack} />
      </div>
    ) : null}
  </aside>
);
