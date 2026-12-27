import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type {
  HermesProjectFileSearchMatch,
  HermesProjectRecord,
} from '../../../shared/types/hermesProjectTypes';
import { Input } from '../../components/ui/input';
import { Sheet } from '../../components/ui/sheet';
import { Listbox, ListboxGroup, ListboxOption } from '../../components/ui/listbox';
import { useListNavigation } from '../../components/ui/use-list-navigation';
import { ConversationMark } from './ConversationMark';
import { conversationAgent, conversationMeta, conversationTitle, kindLabel } from './conversationKinds';
import { taskCounts, useKanbanSnapshot } from './kanbanActivity';
import { SEARCH_DELAY_MS } from './ProjectFiles';
import { ScopeTag } from './ScopeTag';
import {
  CONVERSATIONS_PER_SCOPE,
  FILES_PER_SCOPE,
  GO_TO,
  matchAgents,
  matchConversations,
  matchGoTo,
  recentConversations,
  scopeName,
  scopeOrder,
  splitMatch,
  type GoToPage,
} from './searchResults';

const SearchIcon: React.FC = () => (
  <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <circle cx="9" cy="9" r="5" />
    <path d="M13 13l4 4" />
  </svg>
);

const AllChatsIcon: React.FC = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M5.5 4h8M5.5 8h8M5.5 12h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    <circle cx="2.6" cy="4" r="0.9" fill="currentColor" />
    <circle cx="2.6" cy="8" r="0.9" fill="currentColor" />
    <circle cx="2.6" cy="12" r="0.9" fill="currentColor" />
  </svg>
);

const MentionsIcon: React.FC = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="2.6" stroke="currentColor" strokeWidth="1.5" />
    <path
      d="M10.6 8v1.2a1.9 1.9 0 0 0 3.8 0V8A6.4 6.4 0 1 0 11.6 13.4"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  </svg>
);

const TasksIcon: React.FC = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.5" />
    <path
      d="M5.2 6.1l1.1 1.1 2-2.1M5.2 10.4h5.6"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const FileIcon: React.FC = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <path d="M4 1.8h5.2L12.5 5v9.2H4z" strokeLinejoin="round" />
    <path d="M9 1.8V5.3h3.5" strokeLinejoin="round" />
  </svg>
);

const GO_TO_ICON: Record<GoToPage, React.FC> = {
  'all-chats': AllChatsIcon,
  mentions: MentionsIcon,
  tasks: TasksIcon,
};

/** The search button in the left panel's header (spec decision 17). */
export const SearchButtonIcon = SearchIcon;

/** `text` with the query's first match marked. */
const Marked: React.FC<{ text: string; query: string }> = ({ text, query }) => {
  const parts = splitMatch(text, query);
  if (!parts) return <>{text}</>;
  return (
    <>
      {parts[0]}
      <mark>{parts[1]}</mark>
      {parts[2]}
    </>
  );
};

interface Entry {
  key: string;
  label: React.ReactNode;
  title: string;
  icon: React.ReactNode;
  description?: React.ReactNode;
  hint?: React.ReactNode;
  open: () => void;
}

interface Group {
  key: string;
  label: React.ReactNode;
  entries: Entry[];
}

/** File names matching the query in every project, by project id, a pause after typing stops. */
function useFileMatches(
  projects: readonly HermesProjectRecord[],
  query: string,
  enabled: boolean
): Record<string, HermesProjectFileSearchMatch[]> {
  const [matches, setMatches] = useState<Record<string, HermesProjectFileSearchMatch[]>>({});
  const trimmed = query.trim();
  const projectIds = projects.map((p) => p.id).join('\n');
  useEffect(() => {
    if (!enabled || !trimmed || !projectIds) {
      setMatches({});
      return;
    }
    let current = true;
    // The last results stay until the next ones arrive, so typing doesn't blank the list.
    const timer = setTimeout(() => {
      void Promise.all(
        projectIds.split('\n').map(async (projectId) => {
          // A project whose folders can't be searched lists no files.
          try {
            const result = await window.electronAPI.projects.searchFiles({ projectId, query: trimmed });
            return [projectId, result.success ? (result.matches ?? []) : []] as const;
          } catch {
            return [projectId, []] as const;
          }
        })
      ).then((pairs) => {
        if (current) setMatches(Object.fromEntries(pairs));
      });
    }, SEARCH_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [enabled, trimmed, projectIds]);
  return matches;
}

export interface SearchPaletteProps {
  onClose: () => void;
  threads: readonly HermesChatThreadSummary[];
  agents: readonly AgentProfile[];
  projects: readonly HermesProjectRecord[];
  /** Where a conversation is listed (`conversationScope`). */
  scopeOf: (thread: HermesChatThreadSummary) => string | null | undefined;
  /** The scope shown, listed first for a query. */
  currentProjectId: string | null;
  /** Replies to your @s you haven't seen (ADR 0023 §6). */
  mentionsUnseen: number;
  /** Search project file names too; they open in a project's preview, which needs host folders. */
  searchFiles: boolean;
  onOpenConversation: (threadId: string) => void;
  onOpenAgent: (slug: string) => void;
  onOpenFile: (projectId: string, file: HermesProjectFileSearchMatch) => void;
  onGoTo: (page: GoToPage) => void;
}

/**
 * Search and Go to (ADR 0084 §8, quiet start spec decision 17), opened by the left header's
 * search button and ⌘K. Before typing: recent conversations in every scope, then Go to's pages.
 * Typed: conversation titles and file names in every scope, under each scope's name, then
 * agents, who are in every scope. Opening a result in another scope switches to it.
 */
export const SearchPalette: React.FC<SearchPaletteProps> = ({
  onClose,
  threads,
  agents,
  projects,
  scopeOf,
  currentProjectId,
  mentionsUnseen,
  searchFiles,
  onOpenConversation,
  onOpenAgent,
  onOpenFile,
  onGoTo,
}) => {
  const listId = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const kanban = useKanbanSnapshot();
  const files = useFileMatches(projects, query, searchFiles);
  const typed = query.trim() !== '';

  // Escape and a click outside give focus back to what had it; a pick moves on from there.
  const openerRef = useRef<Element | null>(null);
  useEffect(() => {
    openerRef.current = document.activeElement;
  }, []);
  const dismiss = () => {
    onClose();
    const opener = openerRef.current;
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  };

  const groups = useMemo<Group[]>(() => {
    const projectOf = (id: string | null) => projects.find((p) => p.id === id) ?? null;
    const conversationEntry = (thread: HermesChatThreadSummary, description: React.ReactNode): Entry => {
      const title = conversationTitle(thread, agents);
      return {
        key: `chat:${thread.id}`,
        label: <Marked text={title} query={query} />,
        title,
        icon: (
          <ConversationMark
            kind={thread.kind ?? 'hermes'}
            agent={conversationAgent(thread, agents)}
            size={18}
            className={thread.kind === 'side' || thread.kind === 'dm' ? 'is-neutral' : undefined}
          />
        ),
        description,
        open: () => onOpenConversation(thread.id),
      };
    };
    const counts = taskCounts(kanban.tasks);
    const goToEntries = matchGoTo(query, kanban.available ? ['all-chats', 'mentions', 'tasks'] : ['all-chats', 'mentions']).map(
      (page): Entry => {
        const entry = GO_TO.find((g) => g.page === page)!;
        const Icon = GO_TO_ICON[page];
        const hint =
          page === 'mentions' && mentionsUnseen > 0
            ? `${mentionsUnseen} new`
            : page === 'tasks' && counts.needs > 0
              ? `${counts.needs} ${counts.needs === 1 ? 'needs' : 'need'} you`
              : undefined;
        return {
          key: `goto:${page}`,
          label: entry.label,
          title: entry.label,
          icon: <Icon />,
          description: entry.line,
          hint,
          open: () => onGoTo(page),
        };
      }
    );
    const goTo: Group = { key: 'goto', label: 'Go to', entries: goToEntries };

    if (!typed) {
      const recent: Group = {
        key: 'recent',
        label: 'Recent',
        entries: recentConversations(threads).map((thread) => {
          const scope = scopeOf(thread);
          return conversationEntry(
            thread,
            scope === undefined ? kindLabel(thread.kind, agents) : scopeName(scope, projects)
          );
        }),
      };
      return [recent, goTo].filter((g) => g.entries.length > 0);
    }

    const conversations = matchConversations(threads, agents, query);
    const findThread = (id: string) => threads.find((t) => t.id === id) ?? null;
    const scopes: Group[] = scopeOrder(projects, currentProjectId).map((scopeId) => {
      const here = conversations
        .filter((t) => scopeOf(t) === scopeId)
        .slice(0, CONVERSATIONS_PER_SCOPE)
        .map((thread) => conversationEntry(thread, conversationMeta(thread, agents, findThread)));
      const fileEntries = (scopeId === null ? [] : (files[scopeId] ?? []))
        .slice(0, FILES_PER_SCOPE)
        .map((file): Entry => {
          const name = file.relPath.split('/').pop() ?? file.relPath;
          const dir = file.relPath.split('/').slice(0, -1).join('/');
          return {
            key: `file:${scopeId}:${file.sourceId}:${file.relPath}`,
            label: <Marked text={name} query={query} />,
            title: file.relPath,
            icon: <FileIcon />,
            description: dir || 'File',
            open: () => onOpenFile(scopeId as string, file),
          };
        });
      return {
        key: `scope:${scopeId ?? 'home'}`,
        label: <ScopeTag project={projectOf(scopeId)} />,
        entries: [...here, ...fileEntries],
      };
    });
    const agentGroup: Group = {
      key: 'agents',
      label: 'Agents, in every scope',
      entries: matchAgents(agents, query).map((agent) => ({
        key: `agent:${agent.slug}`,
        label: <Marked text={agent.displayName} query={query} />,
        title: agent.displayName,
        icon: <ConversationMark kind="dm" agent={agent} size={18} />,
        description: agent.role,
        open: () => onOpenAgent(agent.slug),
      })),
    };
    return [...scopes, agentGroup, goTo].filter((g) => g.entries.length > 0);
  }, [
    typed,
    query,
    threads,
    agents,
    projects,
    scopeOf,
    currentProjectId,
    files,
    kanban.available,
    kanban.tasks,
    mentionsUnseen,
    onOpenConversation,
    onOpenAgent,
    onOpenFile,
    onGoTo,
  ]);

  const flat = groups.flatMap((g) => g.entries);
  const pick = (entry: Entry | undefined) => {
    if (!entry) return;
    onClose();
    entry.open();
  };
  const nav = useListNavigation({
    id: listId,
    open: flat.length > 0,
    count: flat.length,
    active: Math.min(active, flat.length - 1),
    onActiveChange: setActive,
    onPick: (index) => pick(flat[index]),
    onClose: dismiss,
  });

  let index = -1;
  return (
    <Sheet
      open
      onClose={dismiss}
      label="Search and go to"
      className="wb-search-sheet"
      backdropClassName="wb-search-backdrop"
    >
      <div className="wb-search-field">
        <SearchIcon />
        <Input
          autoFocus
          type="text"
          aria-label="Search chats, files and agents"
          placeholder="Search chats, files and agents, or go to…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          {...nav.fieldProps}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              dismiss();
              return;
            }
            nav.handleKeyDown(event);
          }}
        />
        <kbd aria-hidden="true">esc</kbd>
      </div>
      {flat.length > 0 ? (
        <Listbox id={listId} className="wb-search-results" aria-label={typed ? 'Results' : 'Recent and Go to'}>
          {groups.map((group) => (
            <ListboxGroup key={group.key} label={group.label}>
              {group.entries.map((entry) => {
                index += 1;
                const at = index;
                return (
                  <ListboxOption
                    key={entry.key}
                    id={nav.optionId(at)}
                    active={at === Math.min(active, flat.length - 1)}
                    onPick={() => pick(entry)}
                    icon={entry.icon}
                    description={entry.description}
                    hint={entry.hint}
                    title={entry.title}
                  >
                    {entry.label}
                  </ListboxOption>
                );
              })}
            </ListboxGroup>
          ))}
        </Listbox>
      ) : null}
      {typed ? (
        <p className="wb-search-note" role="status">
          {flat.length === 0 ? `Nothing in any scope is called “${query.trim()}”. ` : null}
          Search looks at chat titles, file names and agents in every scope, not at what was said.
        </p>
      ) : null}
    </Sheet>
  );
};
