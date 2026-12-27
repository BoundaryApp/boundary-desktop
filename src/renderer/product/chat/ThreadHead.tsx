import React, { useState } from 'react';
import type { HermesConversationKind } from '../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import { builtinAgentName } from '../../../shared/hermesAgentIdentity';
import { ConversationMark } from './ConversationMark';
import { DmTabs, type DmTab } from './MentionsPane';
import { formatChannelHead } from './channelHead';
import { headKindLine } from './conversationKinds';
import { Menu, MenuContent, MenuItem, MenuNote, MenuTrigger } from '../../components/ui/menu';
import { Button } from '../../components/ui/button';
import { InspectorToggle, useInspectorToggle } from './InspectorToggle';
import { ChannelMembersButton } from './ChannelMembersButton';
import { BoundaryRing } from './BoundaryRing';
import { ScopeChip } from './ScopeSwitcher';
import type { PanelDetails } from './rightPanelDetails';
import { formatShortcut } from '../../../shared/appCommands';
import { isMacPlatform } from '../useAppShortcuts';

export interface ThreadHeadProps {
  kind: HermesConversationKind;
  threadTitle: string;
  agent: AgentProfile | null;
  agents: AgentProfile[];
  channel: ChannelRecord | null;
  startedAt: string | null;
  /** The open conversation's session; null for the empty composer, which has no boundary ring. */
  sessionId?: string | null;
  /**
   * Filed conversations have Move in the title menu (ADR 0024 §5–6). Every conversation's title
   * menu opens its details (ADR 0084 §4).
   */
  filed: boolean;
  /** Set on a branch: "from <parent>" opens the parent. */
  branchedFrom: { parentTitle: string; onOpenParent: () => void } | null;
  onMoveProject?: () => void;
  moveDisabledReason: string | null;
  onMakeChannel?: () => void;
  onRenameChannel?: () => void;
  onDeleteChannel?: () => void;
  /** Set on a chat Hermes holds nothing for: it can be removed from the list. */
  onDeleteChat?: () => void;
  onNewChat?: () => void;
  onOpenAgentDm?: () => void;
  onAddAgentToChannel?: (agent: AgentProfile) => void;
  dmTabs: { active: DmTab; count: number; onChange: (tab: DmTab) => void } | null;
}

/**
 * The conversation's header: mark, title (with its menu), kind line, the scope
 * chip (ADR 0084 §2), the boundary ring, actions. The chip comes after the title, so the title
 * stays where it is when the first project brings the chip.
 */
export const ThreadHead: React.FC<ThreadHeadProps> = ({
  kind,
  threadTitle,
  agent,
  agents,
  channel,
  startedAt,
  sessionId = null,
  filed,
  branchedFrom,
  onMoveProject,
  moveDisabledReason,
  onMakeChannel,
  onRenameChannel,
  onDeleteChannel,
  onDeleteChat,
  onNewChat,
  onOpenAgentDm,
  onAddAgentToChannel,
  dmTabs,
}) => {
  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const inspectorToggle = useInspectorToggle();
  const isChannel = kind === 'channel';
  const isHermesChat = kind === 'hermes';
  const isSideChat = kind === 'side';
  const agentName = agent?.displayName ?? builtinAgentName(agents);
  const channelHead = isChannel ? formatChannelHead(channel, threadTitle) : null;
  const headTitle = channelHead?.title
    ?? (threadTitle.trim() || agent?.displayName || builtinAgentName(agents));
  // Every head names the kind in words, beside the same mark as the rail row (ADR 0023).
  const headKind = headKindLine({ kind, agents, agentName, startedAt });
  const menuItem = (label: string, run: () => void) => <MenuItem onSelect={run}>{label}</MenuItem>;
  // A channel's details are the channel's; any other conversation's are its agent's.
  const detailsAgent = isChannel ? null : (agent ?? agents.find((a) => a.builtIn) ?? null);
  const details: PanelDetails | null =
    isChannel && channel
      ? { kind: 'channel', channelId: channel.id }
      : detailsAgent
        ? { kind: 'agent', slug: detailsAgent.slug }
        : null;
  const showDetails = inspectorToggle && details ? () => inspectorToggle.openDetails(details) : null;
  const titleMenu = filed || showDetails !== null;

  return (
    <div className="wb-thread-head">
      <div className="wb-thread-id">
        <ConversationMark kind={kind} agent={agent} size={24} />
        <span className="wb-thread-id-copy">
          {titleMenu ? (
            <span className="wb-crumbs">
              <span className="wb-title-menu">
                <Menu open={titleMenuOpen} onOpenChange={setTitleMenuOpen}>
                  <MenuTrigger>
                    <button type="button" className={`wb-crumb-title${titleMenuOpen ? ' is-open' : ''}`}>
                      <strong className={isChannel ? 'mono' : undefined} title={headTitle}>
                        {headTitle}
                      </strong>
                      <span className="wb-proj-chev" aria-hidden="true">
                        ▾
                      </span>
                    </button>
                  </MenuTrigger>
                  <MenuContent side="bottom" align="start">
                    {showDetails
                      ? menuItem(isChannel ? 'Channel details' : `${detailsAgent?.displayName ?? 'Agent'} details`, showDetails)
                      : null}
                    {filed ? (
                      <MenuItem
                        disabled={!onMoveProject || Boolean(moveDisabledReason)}
                        title={moveDisabledReason ?? undefined}
                        onSelect={() => onMoveProject?.()}
                      >
                        Move to project…
                      </MenuItem>
                    ) : null}
                    {filed && moveDisabledReason ? <MenuNote>{moveDisabledReason}</MenuNote> : null}
                    {isHermesChat && onMakeChannel ? menuItem('Make channel', onMakeChannel) : null}
                    {isChannel && onRenameChannel ? menuItem('Rename channel…', onRenameChannel) : null}
                    {isChannel && onDeleteChannel ? menuItem('Delete channel…', onDeleteChannel) : null}
                    {onDeleteChat ? menuItem('Delete chat…', onDeleteChat) : null}
                  </MenuContent>
                </Menu>
              </span>
            </span>
          ) : (
            <strong className={isChannel ? 'mono' : undefined} title={headTitle}>
              {headTitle}
            </strong>
          )}
          <span className="wb-thread-kind">
            {headKind}
            {channelHead?.subtitle ? ` · ${channelHead.subtitle}` : null}
            {branchedFrom ? (
              <>
                {' · '}
                <button
                  type="button"
                  className="wb-link wb-branch-from"
                  onClick={branchedFrom.onOpenParent}
                >
                  from {branchedFrom.parentTitle}
                </button>
              </>
            ) : null}
          </span>
        </span>
        <ScopeChip />
        {sessionId ? <BoundaryRing sessionId={sessionId} startedAt={startedAt} /> : null}
      </div>
      {dmTabs && kind === 'dm' ? (
        <DmTabs count={dmTabs.count} />
      ) : null}
      <span className="wb-grow" aria-hidden="true" />
      <span className="wb-thread-head-actions">
        {isHermesChat && onNewChat ? (
          <Button variant="secondary" size="sm" type="button" onClick={onNewChat} title={`New chat (${formatShortcut('new-chat', isMacPlatform())})`}>
            New chat
          </Button>
        ) : null}
        {isSideChat && onOpenAgentDm ? (
          <Button variant="secondary" size="sm" type="button" onClick={onOpenAgentDm}>
            Open DM with {agentName}
          </Button>
        ) : null}
        {isHermesChat && onMakeChannel && !filed ? (
          <Button variant="secondary" size="sm" type="button" onClick={onMakeChannel}>
            Make channel
          </Button>
        ) : null}
        {kind === 'dm' && agent && onAddAgentToChannel ? (
          <Button
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => onAddAgentToChannel(agent)}
          >
            Add to channel
          </Button>
        ) : null}
        {isChannel && channel && inspectorToggle ? (
          <ChannelMembersButton
            channel={channel}
            agents={agents}
            onOpen={() => inspectorToggle.openDetails({ kind: 'channel', channelId: channel.id })}
          />
        ) : null}
        <InspectorToggle />
      </span>
    </div>
  );
};
