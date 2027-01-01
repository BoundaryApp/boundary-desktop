import React, { useMemo, useState } from 'react';
import type {
  HermesChatThreadSummary,
  HermesConversationKind,
} from '../../../shared/types/hermesChat';
import type { AgentProfile, DeletedAgent } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { builtinAgentName, nameOfAgent } from '../../../shared/hermesAgentIdentity';
import { formatRowTime } from '../../../shared/messageTime';
import { newestFirst } from '../../../shared/utils/sort';
import {
  EMPTY_ALL_CHATS_FILTER,
  emptyFilterMessage,
  filterAllChats,
  isFiltered,
  NO_PROJECT_FILTER,
  sourceOptions,
  type AllChatsFilter,
} from './allChatsFilter';
import { ScopeTag } from './ScopeTag';
import { isFiled } from './projectMove';
import { ConversationMark } from './ConversationMark';
import { findRunningTurn, useRunningTurns } from './runningTurns';
import { RunningTurnDot } from './WorkingDot';
import { conversationAgent, conversationMeta, conversationTitle } from './conversationKinds';
import { groupThreadsByRecency } from './groupThreadsByRecency';
import { Button } from '@boundaryapp/ui/button';
import { Checkbox } from '@boundaryapp/ui/checkbox';
import { Chip } from '@boundaryapp/ui/chip';
import { ChipGroup } from '@boundaryapp/ui/chip-group';
import { Input } from '@boundaryapp/ui/input';
import { NativeSelect } from '@boundaryapp/ui/native-select';
import { InspectorToggle } from './InspectorToggle';

interface AllChatsPaneProps {
  threads: HermesChatThreadSummary[];
  agents: AgentProfile[];
  deletedAgents?: DeletedAgent[];
  channels: ChannelRecord[];
  /** The kind chip to start on; "All Hermes chats…" opens on `hermes`. */
  initialKind?: AllChatsFilter['kind'];
  /** Projects for the scope column and filter (ADR 0024 §8 as amended by 0084 §8). */
  projects?: HermesProjectRecord[];
  /** Where a conversation is listed (`conversationScope`). */
  scopeOf: (thread: HermesChatThreadSummary) => string | null | undefined;
  /** The scope filter to start on (a project id or `none` for Home); null is any. */
  initialProject?: string | null;
  sameChat: (a: string | null | undefined, b: string | null | undefined) => boolean;
  onOpen: (threadId: string) => void;
  /** Move the selected conversations; omitted hides selection. */
  onMove?: (threadIds: string[]) => void;
}

const NO_PROJECTS: HermesProjectRecord[] = [];

function ListIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="2.6" cy="4" r="0.9" fill="currentColor" />
      <circle cx="2.6" cy="8" r="0.9" fill="currentColor" />
      <circle cx="2.6" cy="12" r="0.9" fill="currentColor" />
    </svg>
  );
}

/**
 * All chats (was Recent): every conversation of every kind in every scope, newest first, with
 * kind, agent, scope and source filters and title search. A place to jump from, never where the
 * app lands (ADR 0023, keeping 0007's rule); search's Go to opens it (ADR 0084 §8).
 */
export const AllChatsPane: React.FC<AllChatsPaneProps> = ({
  threads,
  agents,
  deletedAgents,
  channels,
  initialKind = 'all',
  projects = NO_PROJECTS,
  scopeOf,
  initialProject = null,
  sameChat,
  onOpen,
  onMove,
}) => {
  const [filter, setFilter] = useState<AllChatsFilter>({
    ...EMPTY_ALL_CHATS_FILTER,
    kind: initialKind,
    project: initialProject,
  });
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const showProjects = projects.length > 0;
  const scopeTag = (thread: HermesChatThreadSummary) => {
    const scope = scopeOf(thread);
    // An agent's thread listed without a scope has no tag.
    return scope === undefined ? null : <ScopeTag project={projects.find((p) => p.id === scope) ?? null} />;
  };
  const toggleSelected = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const set = (patch: Partial<AllChatsFilter>) => setFilter((f) => ({ ...f, ...patch }));

  const hermesName = builtinAgentName(agents);
  const kindChips: Array<{ id: AllChatsFilter['kind']; label: string; mark?: HermesConversationKind }> = [
    { id: 'all', label: 'All' },
    { id: 'hermes', label: hermesName, mark: 'hermes' },
    { id: 'channel', label: 'Channels', mark: 'channel' },
    { id: 'dm', label: 'DMs', mark: 'dm' },
    { id: 'side', label: 'Side chats', mark: 'side' },
  ];
  const agentChoices = useMemo(
    () => [...agents].sort((a, b) => Number(b.builtIn) - Number(a.builtIn)),
    [agents]
  );
  const sources = useMemo(() => sourceOptions(threads), [threads]);

  const shown = useMemo(
    () =>
      filterAllChats(threads, filter, { agents, channels, scopeOf }).sort(newestFirst),
    [threads, filter, agents, channels, scopeOf]
  );
  const groups = useMemo(() => groupThreadsByRecency(shown), [shown]);
  const findThread = (id: string) => threads.find((t) => sameChat(t.id, id)) ?? null;
  const runningTurns = useRunningTurns();

  return (
    <div className="wb-recent-pane">
      <div className="wb-thread-head">
        <div className="wb-thread-id">
          <span className="wb-all-icon">
            <ListIcon />
          </span>
          <span className="wb-thread-id-copy">
            <strong>All chats</strong>
          </span>
        </div>
        <InspectorToggle />
      </div>

      <div className="wb-recent-list">
        <div className="wb-all-tools">
          <Input
            type="search"
            placeholder="Search titles, agents and rooms"
            aria-label="Search all chats"
            value={filter.query}
            onChange={(e) => set({ query: e.target.value })}
          />
          <div className="wb-all-filters" role="toolbar" aria-label="Filter chats">
            <ChipGroup
              type="single"
              aria-label="Kind"
              value={filter.kind}
              onValueChange={(kind) => set({ kind: kind as typeof filter.kind })}
            >
              {kindChips.map((chip) => (
                <Chip
                  key={chip.id}
                  value={chip.id}
                  icon={
                    chip.mark ? (
                      <ConversationMark kind={chip.mark} size={14} className={chip.mark === 'dm' || chip.mark === 'side' ? 'is-neutral' : undefined} />
                    ) : undefined
                  }
                >
                  {chip.label}
                </Chip>
              ))}
            </ChipGroup>
            <span className="wb-all-sep" aria-hidden="true" />
            <NativeSelect
              size="sm" className="max-w-[180px]"
              aria-label="Agent"
              title={
                (filter.agentSlug && nameOfAgent(filter.agentSlug, agents, deletedAgents)) || 'Any agent'
              }
              value={filter.agentSlug ?? ''}
              onChange={(e) => set({ agentSlug: e.target.value || null })}
            >
              <option value="">Any agent</option>
              {agentChoices.map((a) => (
                <option key={a.slug} value={a.slug}>
                  {a.displayName}
                </option>
              ))}
            </NativeSelect>
            {showProjects ? (
              <NativeSelect
                size="sm" className="max-w-[180px]"
                aria-label="Scope"
                title={
                  filter.project === NO_PROJECT_FILTER
                    ? 'Home'
                    : (projects.find((p) => p.id === filter.project)?.name ?? 'Any scope')
                }
                value={filter.project ?? ''}
                onChange={(e) => set({ project: e.target.value || null })}
              >
                <option value="">Any scope</option>
                <option value={NO_PROJECT_FILTER}>Home</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </NativeSelect>
            ) : null}
            {sources.length > 1 || filter.source ? (
              <NativeSelect
                size="sm" className="max-w-[180px]"
                aria-label="Source"
                title={filter.source ?? 'Any source'}
                value={filter.source ?? ''}
                onChange={(e) => set({ source: e.target.value || null })}
              >
                <option value="">Any source</option>
                {sources.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </NativeSelect>
            ) : null}
          </div>
        </div>

        <div role="list" aria-label="All chats">
          {threads.length === 0 ? (
            <p className="wb-empty">No conversations yet.</p>
          ) : shown.length === 0 ? (
            <div className="wb-all-empty" role="status">
              <p>
                {emptyFilterMessage(filter, agents, (id) => projects.find((p) => p.id === id)?.name, deletedAgents)}
              </p>
              <Button variant="secondary" size="sm" type="button" onClick={() => setFilter(EMPTY_ALL_CHATS_FILTER)}>
                Clear filters
              </Button>
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.id} className="wb-time-group" role="group" aria-label={group.label}>
                <div className="wb-time">{group.label}</div>
                {group.threads.map((thread) => {
                  const kind = thread.kind ?? 'hermes';
                  const selectable = Boolean(onMove) && showProjects && isFiled(thread);
                  const isSelected = selected.has(thread.id);
                  return (
                    <div
                      key={thread.id}
                      className={`wb-all-line${isSelected ? ' is-selected' : ''}${
                        selected.size > 0 ? ' has-selection' : ''
                      }`}
                      role="listitem"
                    >
                    {selectable ? (
                      <Checkbox
                        className="wb-all-check"
                        checked={isSelected}
                        aria-label={`Select ${conversationTitle(thread, agents)}`}
                        onChange={() => toggleSelected(thread.id)}
                      />
                    ) : showProjects && onMove ? (
                      <span className="wb-all-check-gap" aria-hidden="true" />
                    ) : null}
                    <button
                      type="button"
                      className="wb-jump wb-all-row"
                      onClick={() => onOpen(thread.id)}
                    >
                      <ConversationMark
                        kind={kind}
                        agent={conversationAgent(thread, agents)}
                        size={24}
                      />
                      <span className="wb-all-copy">
                        <span
                          className={`wb-jump-title${kind === 'channel' ? ' mono' : ''}`}
                          title={conversationTitle(thread, agents)}
                        >
                          {conversationTitle(thread, agents)}
                        </span>
                        <span className="wb-jump-meta" title={conversationMeta(thread, agents, findThread)}>
                          {conversationMeta(thread, agents, findThread)}
                        </span>
                      </span>
                      <RunningTurnDot
                        marked
                        turn={findRunningTurn(runningTurns, thread.id, sameChat)}
                        label={
                          kind === 'channel'
                            ? 'An agent is working in this room'
                            : `${conversationAgent(thread, agents)?.displayName ?? hermesName} is working`
                        }
                      />
                      {showProjects ? <span className="wb-all-scope">{scopeTag(thread)}</span> : null}
                      <span className="wb-all-when">{formatRowTime(Date.parse(thread.updatedAt ?? ''))}</span>
                    </button>
                    </div>
                  );
                })}
              </div>
            ))
          )}
          {selected.size > 0 && onMove ? (
            <div className="wb-bulk-bar" role="toolbar" aria-label="Selected chats">
              <span>{selected.size} selected</span>
              <Button
                variant="primary"
                block
                type="button"
                onClick={() => {
                  onMove([...selected]);
                  setSelected(new Set());
                }}
              >
                Move to project…
              </Button>
              <Button variant="secondary" block type="button" onClick={() => setSelected(new Set())}>
                Clear
              </Button>
            </div>
          ) : null}
          {isFiltered(filter) && shown.length > 0 ? (
            <p className="wb-quiet">
              Showing {shown.length} of {threads.length}.{' '}
              <button type="button" className="wb-link" onClick={() => setFilter(EMPTY_ALL_CHATS_FILTER)}>
                Clear filters
              </button>
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
};
