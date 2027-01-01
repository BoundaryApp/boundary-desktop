import React, { useMemo, useRef, useState } from 'react';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import { Button } from '@boundaryapp/ui/button';
import type { SameChat } from './chatIdentity';
import { AgentMark, ConversationMark } from './ConversationMark';
import { findRunningTurn, useRunningTurns } from './runningTurns';
import { RunningTurnDot, WorkingDot } from './WorkingDot';
import { HeldRow } from './HeldRow';
import { LIVENESS_TONE, runningTaskByAssignee, taskLiveness, useKanbanSnapshot } from './kanbanActivity';
import { useNowSeconds } from '../../lib/time';
import {
  heldOrder,
  whosHereLists,
  type WhosHereAgent,
  type WhosHereChannel,
  type WhosHereProject,
} from './whosHereModel';
import type { ProjectAgentMembership } from '../../../shared/projectAgents';
import { AddAgentMenu, AgentJoinedNote } from './AddAgentMenu';
import type { PanelDetails } from './rightPanelDetails';
import { PlusIcon } from './panelIcons';
import { canNowReachText, type ProjectReach } from './projectAgentReach';
import { useWhosHereCollapse, whosHereRowKey } from './whosHerePref';
import { WaitingDot, WaitingLine, useWaiting } from './waitingMarks';
import { rowKey, type WaitingRow } from './waitingModel';
import './whosHere.css';

export interface WhosHereProps {
  agents: AgentProfile[];
  channels: ChannelRecord[];
  threads: HermesChatThreadSummary[];
  standingDmByAgent: Record<string, string | null>;
  /** Each agent's thread in a project (quiet start decision 9). */
  projectThreadsByAgent?: Record<string, Record<string, string | null>>;
  /** The scope: a project id, or null for Home. */
  projectId: string | null;
  scopeName: string;
  /** The open conversation, highlighted where it is listed; null when none is open. */
  activeThreadId: string | null;
  sameChat: SameChat;
  /** A personality's row: its thread. */
  onOpenAgent: (agentSlug: string) => void;
  /** The main agent's row: it has chats, not a thread, so a new chat in this scope. */
  onOpenMainAgent: () => void;
  onOpenChannel: (channel: ChannelRecord) => void;
  onOpenThread: (id: string) => void;
  onNewChannel: () => void;
  onNewAgent: () => void;
  /** Every agent, with edit and add to channel, until agent details replace it (spec phase 7). */
  onOpenRoster: () => void;
  /** Which agents are in which projects; null until main answers (quiet start decision 8). */
  membership?: ProjectAgentMembership | null;
  projects?: readonly WhosHereProject[];
  /** Adds an agent to the scope's project; resolves true once it is in. */
  onAddAgent?: (agent: AgentProfile, reach: ProjectReach | null) => Promise<boolean>;
  /** A row's **›**: its details in place of the list (quiet start decision 10). */
  onShowDetails?: (details: PanelDetails) => void;
}

/** Keeps `items` in the order last shown while `held`, by key (quiet start decision 15). */
function useHeld<T>(items: T[], keyOf: (item: T) => string, held: boolean): T[] {
  const shown = useRef<string[] | null>(null);
  const byKey = new Map(items.map((item) => [keyOf(item), item]));
  const order = heldOrder(shown.current, items.map(keyOf), held);
  shown.current = order;
  return order.map((key) => byKey.get(key)).filter((item): item is T => item !== undefined);
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={open ? 'is-open' : undefined}>
      <path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}



const sideChatsLabel = (n: number): string => `${n} side chat${n === 1 ? '' : 's'}`;

/**
 * The right panel's list of who is in the scope (ADR 0084 §3, quiet start decision 7): agents at
 * the top, and the scope's channels docked at the bottom under a heading that is there before the
 * first channel. Side chats sit under the channel or agent they branched from. While the pointer
 * is over the panel, rows keep their places.
 */
export const WhosHere: React.FC<WhosHereProps> = ({
  agents,
  channels,
  threads,
  standingDmByAgent,
  projectThreadsByAgent,
  projectId,
  scopeName,
  activeThreadId,
  sameChat,
  onOpenAgent,
  onOpenMainAgent,
  onOpenChannel,
  onOpenThread,
  onNewChannel,
  onNewAgent,
  onOpenRoster,
  membership = null,
  projects,
  onAddAgent,
  onShowDetails,
}) => {
  const [held, setHeld] = useState(false);
  const collapse = useWhosHereCollapse();
  const lists = useMemo(
    () =>
      whosHereLists({
        agents,
        channels,
        threads,
        standingDmByAgent,
        projectThreadsByAgent,
        projectId,
        sameChat,
        membership,
        projects,
      }),
    [agents, channels, threads, standingDmByAgent, projectThreadsByAgent, projectId, sameChat, membership, projects]
  );
  // The note after adding an agent, for the project it was added to.
  const [joined, setJoined] = useState<{ projectId: string; title: string; body: string } | null>(null);
  const addAgent = (agent: AgentProfile, reach: ProjectReach | null) => {
    if (!projectId || !onAddAgent) return;
    const scope = projectId;
    void onAddAgent(agent, reach).then((added) => {
      if (!added) return;
      setJoined({
        projectId: scope,
        title: `${agent.displayName} is in ${scopeName}.`,
        body: canNowReachText(agent.displayName, scopeName, reach),
      });
    });
  };
  const shownAgents = useHeld(lists.agents, (a) => a.agent.slug, held);
  const shownChannels = useHeld(lists.channels, (c) => c.channel.id, held);

  const runningTurns = useRunningTurns();
  const turnOf = (id: string | null) => (id ? findRunningTurn(runningTurns, id, sameChat) : null);
  const kanban = useKanbanSnapshot();
  const kanbanByAgent = runningTaskByAssignee(kanban.tasks);
  const nowS = useNowSeconds(5000);
  const isActive = (id: string | null) => Boolean(id && activeThreadId && sameChat(id, activeThreadId));
  const waiting = useWaiting();
  const waitsOn = (row: WaitingRow) => waiting.byRow.get(rowKey(row)) ?? [];
  /** A row's name, with the line saying who asked under it when something waits there. */
  const titled = (title: React.ReactNode, waits: ReturnType<typeof waitsOn>) =>
    waits.length > 0 ? (
      <span className="wb-wait-copy">
        {title}
        <WaitingLine items={waits} />
      </span>
    ) : (
      title
    );

  const sideRows = (sides: HermesChatThreadSummary[], agentOf: (side: HermesChatThreadSummary) => AgentProfile | null) => (
    <div className="wb-here-kids">
      {sides.map((side) => {
        const waits = waitsOn({ type: 'chat', id: side.id });
        const turn = turnOf(side.id);
        return (
          <HeldRow key={side.id} turn={turn} name={side.title || 'Side chat'}>
            {(held) => (
              <button
                {...held}
                type="button"
                className={`wb-row has-mark wb-here-side${isActive(side.id) ? ' is-on' : ''}`}
                onClick={() => onOpenThread(side.id)}
              >
                <ConversationMark kind="side" agent={agentOf(side)} size={14} />
                {titled(
                  <span className="wb-row-title" title={side.title || 'Side chat'}>
                    {side.title || 'Side chat'}
                  </span>,
                  waits
                )}
                <RunningTurnDot marked turn={turn} label="An agent is working" />
                {waits.length > 0 ? <WaitingDot /> : null}
              </button>
            )}
          </HeldRow>
        );
      })}
    </div>
  );

  /** A row that may have side chats under it: its twisty, the row itself, then the side chats. */
  const block = (input: {
    rowKey: string;
    name: string;
    sides: HermesChatThreadSummary[];
    row: (open: boolean) => React.ReactNode;
    agentOf: (side: HermesChatThreadSummary) => AgentProfile | null;
    /** After the row, on its line: an action of its own. */
    end?: React.ReactNode;
  }) => {
    const hasSides = input.sides.length > 0;
    const open = hasSides && collapse.isOpen(input.rowKey);
    return (
      <div key={input.rowKey} className="wb-here-block">
        <div className="wb-here-line">
          {hasSides ? (
            <Button
              type="button"
              variant="quiet"
              size="icon-xs"
              className="wb-here-twisty"
              aria-expanded={open}
              aria-label={`${open ? 'Collapse' : 'Expand'} ${input.name}`}
              title={open ? 'Collapse' : 'Expand'}
              onClick={() => collapse.toggle(input.rowKey)}
            >
              <ChevronIcon open={open} />
            </Button>
          ) : (
            <span className="wb-here-twisty is-none" aria-hidden="true" />
          )}
          {input.row(open)}
          {input.end}
        </div>
        {open ? sideRows(input.sides, input.agentOf) : null}
      </div>
    );
  };

  const count = (sides: HermesChatThreadSummary[], open: boolean) =>
    !open && sides.length > 0 ? (
      <span className="wb-here-count" aria-label={sideChatsLabel(sides.length)}>
        {sides.length}
      </span>
    ) : null;

  /** The **›** at the end of a row, shown on hover or focus. */
  const more = (name: string, details: PanelDetails) =>
    onShowDetails ? (
      <Button
        type="button"
        variant="quiet"
        size="icon-xs"
        className="wb-here-more"
        aria-label={`Details for ${name}`}
        title="Details"
        onClick={() => onShowDetails(details)}
      >
        <ChevronIcon open={false} />
      </Button>
    ) : undefined;

  const agentSub = ({ agent, main, projectNames }: WhosHereAgent): string => {
    if (main) return projectId ? 'Main agent · in every project' : 'Main agent';
    return projectNames.length > 0 ? `${agent.role} · also in ${projectNames.join(', ')}` : agent.role;
  };

  const agentRow = (item: WhosHereAgent) => {
    const { agent, main, threadId, sides } = item;
    const boardTask = kanbanByAgent.get(agent.slug) ?? null;
    const turn = turnOf(threadId);
    const waits = waitsOn({ type: 'agent', slug: agent.slug });
    return block({
      rowKey: whosHereRowKey('agent', agent.slug),
      name: agent.displayName,
      sides,
      agentOf: () => agent,
      row: (open) => (
        <HeldRow turn={turn} name={agent.displayName}>
          {(held) => (
            <button
              {...held}
              type="button"
              className={`wb-row wb-dm-row${!main && isActive(threadId) ? ' is-on' : ''}`}
              title={main ? `New chat with ${agent.displayName}` : undefined}
              onClick={() => (main ? onOpenMainAgent() : onOpenAgent(agent.slug))}
            >
              <AgentMark agent={agent} />
              <span className="wb-dm-copy">
                <span className="name" title={agent.displayName}>
                  {agent.displayName}
                </span>
                {waits.length > 0 ? (
                  <WaitingLine items={waits} />
                ) : (
                  <span className="sub">{agentSub(item)}</span>
                )}
              </span>
              {turn ? (
                <RunningTurnDot marked turn={turn} label={`${agent.displayName} is working`} />
              ) : boardTask ? (
                <WorkingDot
                  label={`Working on: ${boardTask.title}`}
                  tone={LIVENESS_TONE[taskLiveness(boardTask, nowS)]}
                />
              ) : null}
              {waits.length > 0 ? <WaitingDot /> : null}
              {count(sides, open)}
            </button>
          )}
        </HeldRow>
      ),
      end: more(agent.displayName, { kind: 'agent', slug: agent.slug }),
    });
  };

  const channelRow = ({ channel, sides }: WhosHereChannel) => {
    const waits = waitsOn({ type: 'channel', id: channel.id });
    return block({
      rowKey: whosHereRowKey('channel', channel.id),
      name: `#${channel.slug}`,
      sides,
      agentOf: (side) => agents.find((a) => a.slug === side.agentSlug) ?? null,
      row: (open) => (
        <HeldRow turn={turnOf(channel.sessionId)} name={`#${channel.slug}`}>
          {(held) => (
            <button
              {...held}
              type="button"
              className={`wb-row has-mark${isActive(channel.sessionId) ? ' is-on' : ''}`}
              onClick={() => onOpenChannel(channel)}
            >
              <ConversationMark kind="channel" />
              {titled(
                <span className="wb-row-title mono" title={channel.slug}>
                  {channel.slug}
                </span>,
                waits
              )}
              <RunningTurnDot
                marked
                turn={turnOf(channel.sessionId)}
                label={`An agent is working in #${channel.slug}`}
              />
              {waits.length > 0 ? <WaitingDot /> : null}
              {count(sides, open)}
            </button>
          )}
        </HeldRow>
      ),
      end: more(`#${channel.slug}`, { kind: 'channel', channelId: channel.id }),
    });
  };

  return (
    <div
      className="wb-here"
      data-held={held ? 'true' : undefined}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
    >
      <div className="wb-here-agents" aria-label="Agents" role="group">
        {shownAgents.map(agentRow)}
        {joined && joined.projectId === projectId ? (
          <AgentJoinedNote title={joined.title} body={joined.body} onDismiss={() => setJoined(null)} />
        ) : null}
        {projectId && onAddAgent ? (
          <AddAgentMenu
            projectId={projectId}
            projectName={scopeName}
            others={lists.others}
            channels={channels}
            onAdd={addAgent}
            onNewAgent={onNewAgent}
          />
        ) : (
          <button type="button" className="wb-row wb-here-hint" onClick={onNewAgent}>
            <PlusIcon />
            <span className="wb-row-title">New agent…</span>
          </button>
        )}
        <button type="button" className="wb-link-row wb-here-hint" onClick={onOpenRoster}>
          All agents…
        </button>
      </div>
      <section className="wb-here-dock" aria-label="Channels">
        <div className="wb-sect wb-here-dock-head">
          <button
            type="button"
            className="wb-here-dock-toggle"
            aria-expanded={collapse.dockOpen}
            onClick={collapse.toggleDock}
          >
            <ChevronIcon open={collapse.dockOpen} />
            Channels
          </button>
          {!collapse.dockOpen && lists.channels.length > 0 ? (
            <span className="wb-here-count" aria-label={`${lists.channels.length} channels`}>
              {lists.channels.length}
            </span>
          ) : null}
          <Button
            type="button"
            variant="quiet"
            size="icon-sm"
            title="New channel"
            aria-label="New channel"
            onClick={onNewChannel}
          >
            <PlusIcon />
          </Button>
        </div>
        {collapse.dockOpen ? (
          shownChannels.length > 0 ? (
            <div className="wb-here-dock-list">{shownChannels.map(channelRow)}</div>
          ) : (
            <p className="wb-rail-empty wb-here-empty">
              None in {scopeName} yet. A channel is a room where several agents work together.
            </p>
          )
        ) : null}
      </section>
    </div>
  );
};
