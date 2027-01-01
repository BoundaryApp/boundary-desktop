import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HermesChatThreadSummary, HermesConversationKind } from '../../../shared/types/hermesChat';
import { BUILTIN_ASSISTANT_SLUG, type AgentProfile } from '../../../shared/types/hermesAgentTypes';
import { builtinAgentName } from '../../../shared/hermesAgentIdentity';
import { agentThreadFor, agentThreadId } from '../../../shared/agentThreads';
import { agentInProject } from '../../../shared/projectAgents';
import { newestFirst } from '../../../shared/utils/sort';
import { HermesChatRuntimeProvider, type SentElsewhere } from './HermesChatRuntimeProvider';
import { WorkbenchThread } from './WorkbenchThread';
import { AddFolderSheet } from './AddFolderSheet';
import { NewProjectSheet } from './NewProjectSheet';
import { useCodingFolders } from './codingFoldersStore';
import { AgentDeleteSheet } from './AgentDeleteSheet';
import { AgentCreateSheet, AgentRosterSheet } from './AgentSheets';
import { SoulSheet } from './SoulSheet';
import { RightInspector, type ShownDetails } from './RightInspector';
import { agentScopeNames, useRightPanelDetails } from './rightPanelDetails';
import { rowKey } from './waitingModel';
import {
  AddToChannelSheet,
  ChannelCreateSheet,
  ChannelDeleteSheet,
  ChannelRenameSheet,
  FailedChatDeleteSheet,
  MakeChannelSheet,
} from './ChannelSheets';
import { AllChatsPane } from './AllChatsPane';
import { ConversationMark } from './ConversationMark';
import { Tabs, TabsContent } from '@boundaryapp/ui/tabs';
import { DmTabs, MentionsPane, type DmTab } from './MentionsPane';
import { TaskPane, type TaskOrigin } from './TaskPane';
import { TasksPane, type TasksView } from './TasksPane';
import { clearTaskOpenRequest, useTaskOpenRequest } from './kanbanActivity';
import { ChatRail, railOrder } from './ChatRail';
import { LeftPanel } from './LeftPanel';
import { SearchPalette } from './SearchPalette';
import type { GoToPage } from './searchResults';
import type { HermesProjectFileSearchMatch } from '../../../shared/types/hermesProjectTypes';
import type { CenterMode } from './centerMode';
import { conversationTitle, headKindLine } from './conversationKinds';
import { useAppCommand } from '../useAppShortcuts';
import {
  useCirclesState,
  useCircleChannels,
  openCircle,
  ShareToCircleSheet,
  type CircleShareDraft,
  type CircleShareTarget,
} from '../circles';
import { clearProjectOpenRequest, useProjectOpenRequest } from './projectOpenRequest';
import { resolveOpenRequest, useChatOpenRequests, useChatSendRequests } from './chatOpenRequests';
import { EmptyProjectSheet } from './EmptyProjectSheet';
import { MoveProjectSheet } from './MoveProjectSheet';
import { agentThreadScope, conversationScope } from './conversationScope';
import { inProject } from './projectMove';
import { lastScopeChat, rememberScopeChat } from './scopeMemory';
import { ScopeHeader, ScopeProvider, type ScopeState } from './ScopeSwitcher';
import { WhosHere } from './WhosHere';
import type { ProjectReach } from './projectAgentReach';
import { errorText } from '../../../shared/utils/errorText';
import { findRunningTurn, useRunningTurns } from './runningTurns';
import { useNewChatCancelled } from './heldActions';
import { readChatScreenSnapshot, saveChatScreenSnapshot } from './chatScreenCache';
import { probeLog } from '../../debug/lagProbe';
import { useChatIds } from './useChatIds';
import { useOnChatSwitch } from './useOnChatSwitch';
import { useChatLists } from './useChatLists';
import { useConversationNav } from './useConversationNav';
import { useAgentSheets } from './useAgentSheets';
import { roomForChat, useRoomSheets } from './useRoomSheets';
import { useProjects } from './useProjects';
import { useWritingCheck } from './useWritingCheck';
import { useProjectSources } from './useProjectSources';
import { useProjectSourceWarnings } from './projectSourceWarnings';
import { useInspectorPanel } from './useInspectorPanel';
import { InspectorToggle, InspectorToggleProvider, type InspectorToggleState } from './InspectorToggle';
import { WaitingProvider, useScopeWaiting } from './waitingMarks';
import { useStackCapability } from '../stackCapabilities';
import { ProjectPanel, type ProjectFilePreview } from './ProjectPanel';
import { noteOpenedFile } from './openedFiles';
import { ProjectInferenceSection } from './ProjectInferenceSection';
import type { ChatFiles } from './chatFiles';

const MOVE_RUNNING_REASON = 'A reply is running. Stop it or wait for it to finish, then move.';

/**
 * The chat destination: the rail, the center pane and the inspector, wired to one hook per
 * job (lists, open-chat ids, opening conversations, agent and room sheets, projects, and the
 * Project tab's folders).
 */
export const WorkbenchChatScreen: React.FC = () => {
  // Lists from the last time this screen was shown (it unmounts for Settings and the
  // other destinations), so the rail is not empty while the mount refresh runs.
  const [cached] = useState(readChatScreenSnapshot);
  const [centerMode, setCenterMode] = useState<CenterMode>('conversation');
  const showConversation = useCallback(() => setCenterMode('conversation'), []);

  const ids = useChatIds(cached);
  const lists = useChatLists(cached, ids);
  const { activeThreadId, sameChat } = ids;
  const writingCheck = useWritingCheck();
  const { threads, agents, channels, standingDmByAgent, projectThreadsByAgent, orchestratorSlug, mentions, deletedAgents } = lists;

  const activeThread = useMemo(
    () =>
      threads.find((t) => t.id === activeThreadId) ??
      threads.find((t) => sameChat(t.id, activeThreadId)) ??
      null,
    [threads, activeThreadId, sameChat]
  );
  // An agent's thread with no list row is still that agent's, not the built-in one's.
  const activeAgentSlug = useMemo(
    () =>
      activeThread?.agentSlug ??
      agentThreadFor({ standingDmByAgent, projectThreadsByAgent }, activeThreadId, sameChat)?.agentSlug ??
      BUILTIN_ASSISTANT_SLUG,
    [activeThread, standingDmByAgent, projectThreadsByAgent, activeThreadId, sameChat]
  );
  const activeAgent = useMemo(
    () => agents.find((a) => a.slug === activeAgentSlug) ?? null,
    [agents, activeAgentSlug]
  );
  const activeChannel = useMemo(
    () => roomForChat(activeThread, activeThreadId, channels, sameChat),
    [activeThread, activeThreadId, channels, sameChat]
  );
  const scopeContext = useMemo(
    () => ({ standingDmByAgent, projectThreadsByAgent, threads, sameChat }),
    [standingDmByAgent, projectThreadsByAgent, threads, sameChat]
  );
  /** Where a conversation is listed: Who's here, All chats, search and what opening it shows. */
  const scopeOf = useCallback(
    (thread: HermesChatThreadSummary) => conversationScope(thread, scopeContext),
    [scopeContext]
  );
  // The open agent thread's scope, or that of the agent thread the open side chat came from.
  const activeAgentThreadScope = activeThread ? agentThreadScope(activeThread, scopeContext) : undefined;
  const isChannel = Boolean(activeChannel) || activeThread?.kind === 'channel';
  // With nothing open, the composer starts a Hermes chat on send (ADR 0023).
  const activeKind: HermesConversationKind = isChannel
    ? 'channel'
    : (activeThread?.kind ?? (activeAgentSlug === BUILTIN_ASSISTANT_SLUG ? 'hermes' : 'dm'));

  // A new project opens on its empty composer, in its scope (ADR 0084 §2).
  const { setActiveThreadId, openEmptyComposer } = ids;
  const openCreatedProject = useCallback(() => {
    openEmptyComposer();
    setCenterMode('conversation');
  }, [openEmptyComposer]);
  const projects = useProjects({ cached, ids, lists, activeAgent, onCreated: openCreatedProject });
  const { activeProjectId, showProject } = projects;
  // The open conversation's agent was deleted, here or in another window: go Home. The chat's
  // owner is kept from before, since the lists that named it may already be without it.
  const openOwner = useRef<{ id: string | null; slug: string }>({ id: null, slug: activeAgentSlug });
  useEffect(() => {
    const owner = openOwner.current.id === activeThreadId ? openOwner.current.slug : activeAgentSlug;
    const gone = [owner, activeAgentSlug].some(
      (slug) => deletedAgents.some((a) => a.slug === slug) && !agents.some((a) => a.slug === slug)
    );
    if (!activeThreadId || isChannel || !gone) {
      openOwner.current = { id: activeThreadId, slug: activeAgentSlug };
      return;
    }
    openOwner.current = { id: null, slug: BUILTIN_ASSISTANT_SLUG };
    setActiveThreadId(null);
    if (centerMode === 'conversation') void showProject(null);
  }, [activeThreadId, activeAgentSlug, isChannel, deletedAgents, agents, centerMode, setActiveThreadId, showProject]);
  const nav = useConversationNav({
    ids,
    lists,
    activeThread,
    activeProjectId,
    conversationShown: centerMode === 'conversation',
    showConversation,
  });
  // An agent's thread for the scope shown, or its Home thread when the agent isn't in that
  // project (quiet start decision 9). The main agent has chats, not threads.
  const { openDm: openDmIn } = nav;
  const openAgentThread = useCallback(
    (slug: string) => {
      const project = projects.projects.find((p) => p.id === activeProjectId);
      const agent = agents.find((a) => a.slug === slug);
      const here = project && agent && agentInProject(lists.projectAgents, project, agent, agents);
      return openDmIn(slug, here ? project.id : null);
    },
    [projects.projects, activeProjectId, agents, lists.projectAgents, openDmIn]
  );

  /**
   * Switch scope (ADR 0084 §2, spec decision 5): the panels show the new scope's lists, and the
   * chat area opens the conversation last open there, or the scope's empty composer. Panels that
   * were hidden stay hidden. Picking the scope already shown, with a conversation open, does
   * nothing.
   */
  const { openThread: openConversation } = nav;
  const switchScope = useCallback(
    (projectId: string | null) => {
      if (projectId === activeProjectId && centerMode === 'conversation') return;
      void showProject(projectId);
      const lastId = lastScopeChat(projectId);
      const thread = lastId ? (threads.find((t) => sameChat(t.id, lastId)) ?? null) : null;
      const room = lastId ? roomForChat(thread, lastId, channels, sameChat) : null;
      // A conversation moved to another project since doesn't open here; an agent's thread
      // opens in its own scope (quiet start decision 9).
      const stillHere = room
        ? (room.projectId ?? null) === projectId
        : thread
          ? (scopeOf(thread) ?? null) === projectId
          : false;
      if (lastId && stillHere) {
        void openConversation(room?.sessionId ?? thread?.id ?? lastId);
        return;
      }
      openEmptyComposer();
      setCenterMode('conversation');
    },
    [activeProjectId, centerMode, showProject, threads, channels, sameChat, scopeOf, openConversation, openEmptyComposer]
  );

  const agentSheets = useAgentSheets({ lists, openDm: openAgentThread });
  const soulChanged = agentSheets.soul.changed;
  // A soul-draft card's Apply (ADR 0075 §6): saved only when the soul still has the card's hash.
  const applySoulDraft = useCallback(
    async (payload: { slug: string; soul: string; baseHash: string }): Promise<'applied' | 'conflict' | 'failed'> => {
      const result = await window.electronAPI.agents.saveSoul({
        slug: payload.slug,
        text: payload.soul,
        baseHash: payload.baseHash,
      });
      if (!result.success) return 'failed';
      if (result.conflict) return 'conflict';
      soulChanged();
      return 'applied';
    },
    [soulChanged]
  );
  const soulAgent = agentSheets.soul.target
    ? (agents.find((a) => a.slug === agentSheets.soul.target?.slug) ?? null)
    : null;
  const rooms = useRoomSheets({
    ids,
    lists,
    activeProjectId,
    activeChannel,
    openThread: nav.openThread,
    goToProject: switchScope,
    showConversation,
  });

  // The project the rail shows; picking one in the rail never changes an open chat.
  const railProject = useMemo(
    () => projects.projects.find((p) => p.id === activeProjectId) ?? null,
    [projects.projects, activeProjectId]
  );
  // The open conversation's own project (a DM: the folder it works in). An empty composer
  // with no session yet will start its chat in the rail's project (ADR 0024 §1).
  const conversationProjectId: string | null = !activeThreadId
    ? activeProjectId
    : activeChannel
      ? (activeChannel.projectId ?? null)
      : (activeThread?.projectId ?? null);
  const conversationProject = useMemo(
    () => projects.projects.find((p) => p.id === conversationProjectId) ?? null,
    [projects.projects, conversationProjectId]
  );
  // The left panel shows the scope's project: its files, folders and warnings (ADR 0084 §2).
  const sources = useProjectSources(railProject, projects);
  const codingFolders = useCodingFolders();
  // Which scope the open agent thread belongs to, for its line and composer (decision 9).
  const activeAgentScopeId = activeKind === 'dm' ? activeAgentThreadScope : undefined;
  const activeAgentScope = useMemo(
    () =>
      activeAgentScopeId === undefined
        ? null
        : {
            projectName: activeAgentScopeId
              ? (projects.projects.find((p) => p.id === activeAgentScopeId)?.name ?? 'this project')
              : null,
          },
    [activeAgentScopeId, projects.projects]
  );

  // Agents added to and taken out of the scope's project (quiet start decision 8).
  const { setProjectAgents } = lists;
  const { setProjectToast } = projects;
  const addAgentToProject = useCallback(
    async (agent: AgentProfile, reach: ProjectReach | null): Promise<boolean> => {
      if (!activeProjectId) return false;
      const result = await window.electronAPI.agents
        .addToProject({ projectId: activeProjectId, agentSlug: agent.slug, folders: reach?.folders ?? [] })
        .catch((err: unknown) => ({ success: false as const, error: errorText(err) }));
      if (!result.success) {
        setProjectToast({ text: result.error ?? `Couldn't add ${agent.displayName}.` });
        return false;
      }
      if (result.projectAgents) setProjectAgents(result.projectAgents);
      return true;
    },
    [activeProjectId, setProjectAgents, setProjectToast]
  );
  const removeAgentFromProject = useCallback(
    (agent: AgentProfile) => {
      if (!activeProjectId) return;
      const projectName = railProject?.name ?? 'this project';
      void window.electronAPI.agents
        .removeFromProject({ projectId: activeProjectId, agentSlug: agent.slug })
        .catch((err: unknown) => ({ success: false as const, error: errorText(err) }))
        .then((result) => {
          if (!result.success) {
            setProjectToast({ text: result.error ?? `Couldn't remove ${agent.displayName}.` });
            return;
          }
          if ('projectAgents' in result && result.projectAgents) setProjectAgents(result.projectAgents);
          setProjectToast({ text: `${agent.displayName} is no longer in ${projectName}.` });
        });
    },
    [activeProjectId, railProject, setProjectAgents, setProjectToast]
  );

  const [deletingChat, setDeletingChat] = useState<{ id: string; title: string } | null>(null);
  const [dmTab, setDmTab] = useState<DmTab>('messages');
  // The DM's tab is not remembered: a different conversation opens on Messages.
  useOnChatSwitch(activeThreadId, sameChat, () => setDmTab('messages'));

  // Each open of All chats starts fresh; "All Hermes chats…" starts on the Hermes chip.
  // "All chats in X…" starts on that project (ADR 0024 §8).
  const [allChatsOpen, setAllChatsOpen] = useState<{
    key: number;
    kind: 'all' | 'hermes';
    project?: string | null;
  }>({ key: 0, kind: 'all' });

  /** The kanban task the center pane shows when centerMode is `task`. */
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  // Tasks shows the list or Hermes's board, whichever you used last in this window. The board
  // opens on a task when a task page's Open in board sent you there.
  const [tasksView, setTasksView] = useState<TasksView>('list');
  const [boardTaskId, setBoardTaskId] = useState<string | null>(null);

  // The inspector starts closed and opens on request (ADR 0069). The board needs its width.
  // Project warnings go on the left panel's sidebar button while it is hidden (ADR 0084 §9).
  const sourceWarnings = useProjectSourceWarnings(railProject, sources.inspect);
  const inspectorAvailable = !(centerMode === 'tasks' && tasksView === 'board');
  const inspector = useInspectorPanel({
    viewKey: [centerMode, activeThreadId, activeTaskId, conversationProject?.id].join('|'),
    available: inspectorAvailable,
  });
  // Waiting marks for the scope shown (quiet start decision 14).
  const waiting = useScopeWaiting({
    scope: activeProjectId,
    mentions: lists.mentionsCounted,
    threads,
    channels,
    agents,
    standingDmByAgent,
    projectThreadsByAgent,
    projects: projects.projects,
    sameChat,
  });
  // Details in place of Who's here (ADR 0084 §4–5): they stay through a change of conversation.
  const panelDetails = useRightPanelDetails({
    panelOpen: inspector.open,
    setPanelOpen: inspector.setOpen,
    scope: activeProjectId,
  });
  const inspectorToggle = useMemo<InspectorToggleState | null>(
    () =>
      inspectorAvailable
        ? {
            open: inspector.open,
            waiting: waiting.here,
            toggle: inspector.toggle,
            openDetails: panelDetails.open,
          }
        : null,
    [inspectorAvailable, inspector.open, inspector.toggle, panelDetails.open, waiting.here]
  );
  // Each writing check opens as details (quiet start decision 11): Check under a reply, a file
  // the agent wrote, Check again and Check a file….
  const checkSeq = writingCheck.check?.seq ?? null;
  const openDetailsRef = useRef(panelDetails.open);
  openDetailsRef.current = panelDetails.open;
  useEffect(() => {
    if (checkSeq !== null) openDetailsRef.current({ kind: 'check' });
  }, [checkSeq]);

  // ADR 0078 §6–7: Add to chat puts a reference in this chat's composer, and a file opens its
  // preview as details (quiet start decision 11).
  const composerShown =
    centerMode === 'conversation' && !(activeKind === 'dm' && dmTab === 'channels' && activeAgent);
  const [composerInsert, setComposerInsert] = useState<{ relPath: string; seq: number } | null>(null);
  const addFileToChat = useCallback((relPath: string) => {
    setComposerInsert((previous) => ({ relPath, seq: (previous?.seq ?? 0) + 1 }));
  }, []);
  const openPanelDetails = panelDetails.open;
  const showFilePreview = useCallback(
    (file: ProjectFilePreview) => openPanelDetails({ kind: 'file', file }),
    [openPanelDetails]
  );
  const hostFolders = useStackCapability('hostFolders');
  const hubSourceIn = useCallback(
    async (projectId: string): Promise<string | null> => {
      if (sources.inspect?.projectId === projectId) {
        return sources.inspect.sources.find((row) => row.isHub)?.id ?? null;
      }
      // The open conversation can be in another project than the panel shows, as a DM can.
      const result = await window.electronAPI.projects.inspectSources({ projectId });
      return result.success ? (result.inspect?.sources.find((row) => row.isHub)?.id ?? null) : null;
    },
    [sources.inspect]
  );
  // A file named in a reply's Files line opens its preview (ADR 0078 §7).
  const openProjectFile = useMemo(() => {
    if (!hostFolders || !conversationProject) return undefined;
    const project = conversationProject;
    return (relPath: string) => {
      void hubSourceIn(project.id).then((sourceId) => {
        if (!sourceId) return;
        showFilePreview({
          projectId: project.id,
          sourceId,
          relPath,
          sourceLabel: project.name,
          changed: true,
          inHub: true,
        });
      });
    };
  }, [hostFolders, conversationProject, hubSourceIn, showFilePreview]);

  // Recent's From this chat (§3): the thread lifts the chat's changed files out of the runtime.
  const [chatFiles, setChatFiles] = useState<ChatFiles | null>(null);
  const panelChatFiles =
    centerMode === 'conversation' &&
    chatFiles &&
    railProject &&
    chatFiles.projectId === railProject.id &&
    (chatFiles.sessionId === activeThreadId ||
      (chatFiles.sessionId !== null && activeThreadId !== null && sameChat(chatFiles.sessionId, activeThreadId)))
      ? chatFiles.relPaths
      : undefined;
  // ⌘P (ADR 0084 §8): shows the left panel if it is hidden and focuses its file search.
  const [searchFocus, setSearchFocus] = useState<number | null>(null);
  const searchSeqRef = useRef(0);

  const runningTurns = useRunningTurns();
  const activeRunning = Boolean(
    activeThreadId && findRunningTurn(runningTurns, activeThreadId, sameChat)
  );

  // Hermes chats newest first: the left panel's Chats (quiet start phase 6), in the shown
  // project (ADR 0024 §3).
  const railHermesChats = useMemo(
    () =>
      threads
        .filter((t) => t.kind === 'hermes')
        .sort(newestFirst)
        .filter((t) => inProject(t, activeProjectId)),
    [threads, activeProjectId]
  );
  const railChannels = useMemo(
    () => channels.filter((c) => (c.projectId ?? null) === activeProjectId),
    [channels, activeProjectId]
  );

  // Personalities with a DM, most recently active first, for ⌘[ / ⌘] after the chats and
  // channels. The built-in agent has chats, not a DM, so it is never among them (ADR 0023).
  const personalities = useMemo(() => {
    const lastActive = (slug: string) => {
      const at = threads.find((t) => t.kind === 'dm' && t.agentSlug === slug)?.updatedAt;
      return at ? Date.parse(at) : 0;
    };
    // The Orchestrator shows before its first DM: Boundary made it, so a new install has
    // an agent to start board work with instead of an empty section.
    return agents
      .filter(
        (a) =>
          a.slug !== BUILTIN_ASSISTANT_SLUG &&
          (a.slug === orchestratorSlug ||
            Boolean(standingDmByAgent[a.slug]) ||
            threads.some((t) => t.agentSlug === a.slug && t.kind === 'dm'))
      )
      .sort(
        (a, b) =>
          lastActive(b.slug) - lastActive(a.slug) || a.displayName.localeCompare(b.displayName)
      );
  }, [agents, standingDmByAgent, orchestratorSlug, threads]);

  // The open DM's agent in rooms: the In channels tab and its count.
  const activeAgentMentions = useMemo(
    () => mentions.filter((m) => m.agentSlug === activeAgentSlug),
    [mentions, activeAgentSlug]
  );

  const { adoptResolvedId, emptyOpens, openingRef, activeThreadIdRef, sameChatRef } = ids;
  const { renameThread } = lists;
  const opening = openingRef.current;
  const handleSessionResolved = useCallback(
    (resolvedId: string, storedId?: string, elsewhere?: SentElsewhere) => {
      // The provider unmounts for the other center panes and then can't tell that another chat was
      // opened since; the last callback it was given still knows which opening it was for. The same
      // chat opened again still takes its id, but two empty composers are two chats.
      const left =
        openingRef.current !== opening && !sameChatRef.current(activeThreadIdRef.current, activeThreadId)
          ? { from: activeThreadId }
          : undefined;
      adoptResolvedId(resolvedId, renameThread, storedId, elsewhere ?? left);
    },
    [adoptResolvedId, renameThread, opening, openingRef, activeThreadIdRef, sameChatRef, activeThreadId]
  );

  // Opening a conversation from anywhere (All chats, Mentions, a branch) brings the rail to
  // its project. An agent's thread, or a side chat of one, brings it to the thread's scope (quiet
  // start decision 9); a thread listed without a scope (a snapshot from before) leaves the rail
  // where it was.
  const followProjectId =
    centerMode === 'conversation' && activeThreadId
      ? activeChannel
        ? (activeChannel.projectId ?? null)
        : activeKind === 'dm' || activeAgentThreadScope !== undefined
          ? activeAgentThreadScope
          : activeThread?.projectId
      : undefined;
  // It also follows back when a projects list resets the rail to main's active project.
  const { followProject } = projects;
  useEffect(() => {
    if (followProjectId === undefined || followProjectId === activeProjectId) return;
    followProject(followProjectId);
  }, [followProjectId, activeProjectId, followProject]);

  // What's open in each scope, for switching back (spec decision 5). A conversation counts in
  // its own project; an agent's thread and its side chats in the thread's scope.
  const listedConversation = Boolean(activeThread || activeChannel);
  useEffect(() => {
    if (centerMode !== 'conversation') return;
    if (!activeThreadId) {
      rememberScopeChat(activeProjectId, null);
      return;
    }
    if (!listedConversation) return;
    const unscoped = activeKind === 'dm' ? activeProjectId : conversationProjectId;
    rememberScopeChat(activeAgentThreadScope === undefined ? unscoped : activeAgentThreadScope, activeThreadId);
  }, [centerMode, activeThreadId, listedConversation, activeKind, activeProjectId, conversationProjectId, activeAgentThreadScope]);

  // Lag probe: what the rail and project page are drawn from, logged when it changes.
  useEffect(() => {
    probeLog('chat-screen-mount', { cachedThreads: cached?.threads.length ?? null });
    return () => probeLog('chat-screen-unmount', {});
  }, [cached]);
  const railStateKey = JSON.stringify({
    threads: threads.length,
    railChats: railHermesChats.length,
    railChannels: railChannels.length,
    projects: projects.projects.length,
    activeProjectId,
    activeThreadId,
    centerMode,
    connecting: projects.connecting,
    rpcAvailable: projects.rpcAvailable,
    loadingThreads: lists.loadingThreads,
    threadError: lists.threadError,
    projectError: projects.projectError,
  });
  useEffect(() => {
    probeLog('chat-rail-state', JSON.parse(railStateKey) as Record<string, unknown>);
  }, [railStateKey]);

  useEffect(() => {
    saveChatScreenSnapshot({
      threads,
      activeThreadId,
      idAliases: ids.idAliases,
      agents,
      deletedAgents,
      standingDmByAgent,
      projectThreadsByAgent: lists.projectThreadsByAgent,
      orchestratorSlug,
      projectAgents: lists.projectAgents,
      channels,
      mentions,
      projects: projects.projects,
      activeProjectId,
    });
  }, [
    threads,
    activeThreadId,
    ids.idAliases,
    agents,
    deletedAgents,
    standingDmByAgent,
    lists.projectThreadsByAgent,
    orchestratorSlug,
    lists.projectAgents,
    channels,
    mentions,
    projects.projects,
    activeProjectId,
  ]);

  const { markMentionsSeen } = lists;
  const openMentions = useCallback(() => {
    setCenterMode('mentions');
    void markMentionsSeen();
  }, [markMentionsSeen]);

  const openTask = useCallback((taskId: string) => {
    setActiveTaskId(taskId);
    setCenterMode('task');
  }, []);
  const openTasks = useCallback(() => {
    setBoardTaskId(null);
    setCenterMode('tasks');
  }, []);
  const openBoard = useCallback((taskId: string) => {
    setBoardTaskId(taskId);
    setTasksView('board');
    setCenterMode('tasks');
  }, []);

  // A task notification was clicked.
  const taskOpen = useTaskOpenRequest();
  useEffect(() => {
    if (!taskOpen) return;
    openTask(taskOpen.taskId);
    clearTaskOpenRequest(taskOpen.seq);
  }, [taskOpen, openTask]);

  /** The conversation that filed a task: an agent's DM, a channel, or a Hermes chat. */
  const { openDm, openChannel, openThread, newHermesChat } = nav;
  // Cancel on a new chat's only message takes the chat too. The open one gives way to the
  // empty composer; another chat on screen stays.
  useNewChatCancelled((chatIds) => {
    lists.setThreads((prev) => prev.filter((t) => !chatIds.some((id) => sameChat(t.id, id))));
    const shown = centerMode === 'conversation';
    if (!chatIds.some((id) => activeThreadId && sameChat(id, activeThreadId))) return shown && !activeThreadId;
    ids.setActiveThreadId(null);
    return shown;
  });
  const resolveTaskOrigin = useCallback(
    (sessionId: string | null): TaskOrigin | null => {
      if (!sessionId) return null;
      const agentThread = agentThreadFor(
        { standingDmByAgent, projectThreadsByAgent: lists.projectThreadsByAgent },
        sessionId,
        sameChat
      );
      const agent = agentThread && agents.find((a) => a.slug === agentThread.agentSlug);
      if (agentThread && agent) {
        const scope = agentThread.scope;
        return { label: `${agent.displayName} DM`, open: () => void openDm(agent.slug, scope) };
      }
      const channel = channels.find((c) => sameChat(c.sessionId, sessionId));
      if (channel) return { label: `#${channel.slug}`, open: () => void openChannel(channel) };
      const thread = threads.find((t) => sameChat(t.id, sessionId));
      if (thread) {
        return { label: thread.title || 'a chat', open: () => void openThread(thread.id) };
      }
      return null;
    },
    [agents, standingDmByAgent, lists.projectThreadsByAgent, sameChat, openDm, channels, openChannel, threads, openThread]
  );

  // Search and Go to (ADR 0084 §8): the left header's search button and ⌘K.
  const [searchOpen, setSearchOpen] = useState(false);
  const openAllChats = useCallback(
    (filter?: 'hermes') => {
      // "All chats in X…" opens on the rail's project; Go to's All chats on everything.
      setAllChatsOpen((prev) =>
        filter && projects.projects.length > 0
          ? { key: prev.key + 1, kind: 'all', project: activeProjectId ?? 'none' }
          : { key: prev.key + 1, kind: filter ?? 'all' }
      );
      setCenterMode('all-chats');
    },
    [projects.projects.length, activeProjectId]
  );
  const goTo = useCallback(
    (page: GoToPage) => {
      if (page === 'all-chats') openAllChats();
      else if (page === 'mentions') openMentions();
      else openTasks();
    },
    [openAllChats, openMentions, openTasks]
  );
  // A file from another scope opens once the scope has switched, in the right panel (quiet start
  // decision 11).
  const [fileToOpen, setFileToOpen] = useState<
    { projectId: string; file: HermesProjectFileSearchMatch } | null
  >(null);
  const openFoundFile = useCallback(
    (projectId: string, file: HermesProjectFileSearchMatch) => {
      if (projectId !== activeProjectId || centerMode !== 'conversation') switchScope(projectId);
      setFileToOpen({ projectId, file });
    },
    [activeProjectId, centerMode, switchScope]
  );
  useEffect(() => {
    if (!fileToOpen || railProject?.id !== fileToOpen.projectId) return;
    const project = railProject;
    const { file } = fileToOpen;
    setFileToOpen(null);
    void hubSourceIn(project.id).then((hub) => {
      const inHub = file.sourceId === hub;
      showFilePreview({
        projectId: project.id,
        sourceId: file.sourceId,
        relPath: file.relPath,
        sourceLabel: inHub ? project.name : file.sourceId,
        changed: false,
        inHub,
      });
    });
  }, [fileToOpen, railProject, hubSourceIn, showFilePreview]);

  // ⌘N / ⌘[ / ⌘] from the keyboard or menu bar (useAppShortcuts).
  useAppCommand((command) => {
    if (command === 'search') {
      setSearchOpen((open) => !open);
      return;
    }
    if (command === 'toggle-inspector') {
      inspectorToggle?.toggle();
      return;
    }
    if (command === 'find-file') {
      // Home has no Files; a request left waiting would grab focus on a later open.
      if (!railProject || !hostFolders) return;
      searchSeqRef.current += 1;
      setSearchFocus(searchSeqRef.current);
      return;
    }
    if (command === 'new-chat') {
      void newHermesChat();
      return;
    }
    if (command !== 'prev-thread' && command !== 'next-thread') return;
    const order = railOrder({
      hermesChats: railHermesChats,
      channels: railChannels,
      personalities,
      // Each agent's thread in the scope shown (quiet start decision 9).
      standingDmByAgent: Object.fromEntries(
        personalities.map((a) => [
          a.slug,
          agentThreadId(
            { standingDmByAgent, projectThreadsByAgent: lists.projectThreadsByAgent },
            a.slug,
            activeProjectId
          ),
        ])
      ),
    });
    if (order.length === 0) return;
    const at = activeThreadId ? order.findIndex((id) => sameChat(id, activeThreadId)) : -1;
    const target =
      command === 'next-thread'
        ? order[Math.min(order.length - 1, at + 1)]
        : order[Math.max(0, at - 1)];
    if (target && target !== activeThreadId) void openThread(target);
  });

  // Circles, for sharing a message into one (Circle chats spec decision 14).
  const circlesState = useCirclesState();
  const circles = circlesState.status === 'running' ? circlesState.snapshot.circles : [];
  const circleChannels = useCircleChannels(useMemo(() => circles.map((circle) => circle.key), [circles]));
  const [shareDraft, setShareDraft] = useState<CircleShareDraft | null>(null);
  const [sharedTo, setSharedTo] = useState<CircleShareTarget | null>(null);

  // Another screen asked for a project, such as one a shared folder was just added as.
  const projectOpen = useProjectOpenRequest();
  useEffect(() => {
    if (!projectOpen) return;
    clearProjectOpenRequest(projectOpen.seq);
    void projects.refreshProjects().then(() => switchScope(projectOpen.projectId));
  }, [projectOpen, projects, switchScope]);

  // The desktop panel's ⤢ opens its chat here (ADR 0058 §10).
  useChatOpenRequests((chatId) => void openThread(resolveOpenRequest(chatId, activeThreadId, sameChat)));
  useChatSendRequests({ newChat: (projectId, text) => nav.startChatHere(text, projectId), sendIn: nav.sendInChat });

  const scope = useMemo<ScopeState>(
    () => ({
      projects: projects.projects,
      projectId: activeProjectId,
      connecting: projects.connecting,
      switchTo: switchScope,
      onNewProject: projects.newProject.pick,
      onNewEmptyProject: projects.emptyProject.show,
    }),
    [
      projects.projects,
      activeProjectId,
      projects.connecting,
      switchScope,
      projects.newProject.pick,
      projects.emptyProject.show,
    ]
  );

  const mentionsPaneActions = {
    onOpenInRoom: (m: Parameters<typeof nav.openMentionInRoom>[0]): void =>
      void nav.openMentionInRoom(m),
    onContinue: (m: Parameters<typeof nav.continueMention>[0]): void => void nav.continueMention(m),
    onAskAgain: (m: Parameters<typeof nav.askMentionAgain>[0]): void => void nav.askMentionAgain(m),
  };

  // A project's panel: Chats, Files, Folders and the model footer (ADR 0084 §2).
  const projectPanel = railProject
    ? {
        body: (
          <ProjectPanel
            project={railProject}
            inspect={sources.inspect?.projectId === railProject.id ? sources.inspect : null}
            connecting={projects.connecting}
            rpcAvailable={projects.rpcAvailable}
            chats={{
              chats: railHermesChats,
              activeThreadId: centerMode === 'conversation' ? activeThreadId : null,
              sameChat,
              loading: lists.loadingThreads,
              onOpenThread: (id) => void openThread(id),
              onNewChat: () => void newHermesChat(),
              onOpenAllChats: () => openAllChats('hermes'),
            }}
            onChangeFolder={sources.changeFolder}
            onRevealHub={sources.revealHub}
            onRevealSource={sources.revealSource}
            onRefreshIndex={sources.refreshIndex}
            onAddFolder={sources.addFolder.show}
            onRemoveSource={sources.removeSource}
            onProjectRemoved={(result) => projects.applyProjectsResult(result, true)}
            onCheckFile={() => void writingCheck.pickFile(railProject.id)}
            // Add to chat names a path in the open chat's own folder.
            onAddToChat={
              composerShown && conversationProject?.id === railProject.id ? addFileToChat : undefined
            }
            onPreview={showFilePreview}
            chatFiles={panelChatFiles}
            searchFocusRequest={searchFocus}
            onSearchFocusSeen={() => setSearchFocus(null)}
          />
        ),
        foot: (
          <div className="wb-pp-foot">
            <ProjectInferenceSection
              key={railProject.id}
              project={railProject}
              connecting={projects.connecting}
              patchInference={projects.patchInference}
            />
          </div>
        ),
      }
    : null;

  // What the open details show, looked up now; details whose subject has gone (a deleted
  // channel, a closed check) go back to the list.
  const shownDetails = ((): ShownDetails | null => {
    const details = panelDetails.details;
    if (!details) return null;
    if (details.kind === 'channel') {
      const channel = channels.find((c) => c.id === details.channelId);
      if (!channel) return null;
      return { kind: 'channel', channel, waiting: waiting.byRow.get(rowKey({ type: 'channel', id: channel.id })) ?? [] };
    }
    if (details.kind === 'agent') {
      const agent = agents.find((a) => a.slug === details.slug);
      if (!agent) return null;
      return {
        kind: 'agent',
        agent,
        scopes: agentScopeNames({ agent, agents, membership: lists.projectAgents, projects: projects.projects }),
        // The main agent has chats rather than a thread, so Message starts one in this scope; other agents
        // open their thread for this scope (decision 9).
        onMessage: () => void (agent.builtIn ? newHermesChat() : openAgentThread(agent.slug)),
        onRemove:
          activeProjectId && !agent.builtIn
            ? () => {
                removeAgentFromProject(agent);
                panelDetails.back();
              }
            : undefined,
        scopeName: railProject?.name ?? 'Home',
        onDelete:
          agent.builtIn || agent.slug === orchestratorSlug ? undefined : () => agentSheets.remove.show(agent),
      };
    }
    if (details.kind === 'check') {
      return writingCheck.check ? { kind: 'check', check: writingCheck.check } : null;
    }
    const { file } = details;
    return {
      kind: 'file',
      preview: {
        target: file,
        onAddToChat:
          composerShown && file.inHub && file.projectId === conversationProject?.id
            ? (relPath: string) => {
                noteOpenedFile(file.projectId, file.sourceId, relPath);
                addFileToChat(relPath);
              }
            : undefined,
      },
    };
  })();
  if (panelDetails.details && !shownDetails) panelDetails.drop();

  // Another window may delete the agent while its sheet is open here; a delete under way finishes.
  const removing = agentSheets.remove;
  const removingAgent =
    removing.agent && (removing.busy || agents.some((a) => a.slug === removing.agent?.slug)) ? removing.agent : null;
  const removingRooms = removingAgent ? channels.filter((c) => c.memberSlugs.includes(removingAgent.slug)) : [];

  return (
    <ScopeProvider value={scope}>
    <WaitingProvider value={waiting}>
    <InspectorToggleProvider value={inspectorToggle}>
    <div className="relative flex h-full min-h-0 w-full">
      <LeftPanel
        closeKey={[centerMode, activeThreadId, activeTaskId, activeProjectId].join('|')}
        scope={<ScopeHeader />}
        warning={sourceWarnings.top?.text ?? null}
        showRequest={searchFocus}
        onSearch={() => setSearchOpen(true)}
        renderRail={(head) => (
          <ChatRail
            head={head}
            projects={projects.projects}
            activeProjectId={activeProjectId}
            centerMode={centerMode}
            activeTaskId={activeTaskId}
            onOpenTask={openTask}
            onOpenAllChats={openAllChats}
            agents={agents}
            activeThreadId={activeThreadId}
            sameChat={sameChat}
            loadingThreads={lists.loadingThreads}
            hermesChats={railHermesChats}
            onOpenThread={(id) => void openThread(id)}
            onNewHermesChat={() => void newHermesChat()}
            error={projects.projectError ?? lists.threadError}
            projectPanel={projectPanel}
          />
        )}
      >
      <main className="wb-center">
        {centerMode === 'mentions' ? (
          <div className="wb-recent-pane">
            <div className="wb-thread-head">
              <div className="wb-thread-id">
                <span className="wb-all-icon" aria-hidden="true">@</span>
                <span className="wb-thread-id-copy">
                  <strong>Mentions</strong>
                </span>
              </div>
              <InspectorToggle />
            </div>
            <MentionsPane
              mentions={mentions}
              agents={agents}
              deletedAgents={deletedAgents}
              channels={channels}
              loading={lists.mentionsLoading}
              {...mentionsPaneActions}
            />
          </div>
        ) : centerMode === 'conversation' &&
          activeKind === 'dm' &&
          dmTab === 'channels' &&
          activeAgent ? (
          <Tabs value={dmTab} onValueChange={(value) => setDmTab(value as DmTab)} asChild>
          <div className="wb-recent-pane">
            <div className="wb-thread-head">
              <div className="wb-thread-id">
                <ConversationMark kind="dm" agent={activeAgent} size={24} />
                <span className="wb-thread-id-copy">
                  <strong>{activeAgent.displayName}</strong>
                  <span className="wb-thread-kind">
                    {headKindLine({
                      kind: 'dm',
                      agents,
                      agentName: activeAgent.displayName,
                      startedAt: activeThread?.createdAt ?? null,
                    })}
                  </span>
                </span>
              </div>
              <DmTabs count={activeAgentMentions.length} />
              <span className="wb-grow" aria-hidden="true" />
              <InspectorToggle />
            </div>
            <TabsContent value="channels" className="wb-dm-panel">
              <MentionsPane
                mentions={mentions}
                agents={agents}
                deletedAgents={deletedAgents}
                channels={channels}
                lockedAgent={activeAgent}
                loading={lists.mentionsLoading}
                {...mentionsPaneActions}
              />
            </TabsContent>
          </div>
          </Tabs>
        ) : centerMode === 'task' && activeTaskId ? (
          <TaskPane
            taskId={activeTaskId}
            agents={agents}
            resolveOrigin={resolveTaskOrigin}
            onOpenTasks={openTasks}
            onOpenBoard={openBoard}
          />
        ) : centerMode === 'tasks' ? (
          <TasksPane
            agents={agents}
            project={railProject}
            onOpenTask={openTask}
            view={tasksView}
            onViewChange={(view) => {
              setTasksView(view);
              setBoardTaskId(null);
            }}
            boardTaskId={boardTaskId}
          />
        ) : centerMode === 'all-chats' ? (
          <AllChatsPane
            key={allChatsOpen.key}
            threads={threads}
            agents={agents}
            deletedAgents={deletedAgents}
            channels={channels}
            projects={projects.projects}
            scopeOf={scopeOf}
            initialKind={allChatsOpen.kind}
            initialProject={allChatsOpen.project ?? null}
            sameChat={sameChat}
            onOpen={(id) => void openThread(id)}
            onMove={projects.move.open}
          />
        ) : (
          <HermesChatRuntimeProvider
            sessionId={activeThreadId}
            emptyOpens={emptyOpens}
            agentSlug={activeAgentSlug}
            toolsEnabled={ids.toolsEnabled}
            onSessionResolved={handleSessionResolved}
            sameChat={sameChat}
          >
            <WorkbenchThread
              sessionId={activeThreadId}
              sameChat={sameChat}
              resolveChat={resolveTaskOrigin}
              threadTitle={
                isChannel
                  ? `#${activeChannel?.slug ?? activeThread?.channelSlug ?? 'channel'}`
                  : activeThread
                    ? // The kind and agent as this screen reads them, for a row listed without them.
                      conversationTitle({ ...activeThread, kind: activeKind, agentSlug: activeAgentSlug }, agents)
                    : activeKind === 'dm'
                      ? activeAgent?.displayName || builtinAgentName(agents)
                      : 'New chat'
              }
              agent={isChannel ? null : activeAgent}
              kind={activeKind}
              channel={activeChannel}
              agents={agents}
              deletedAgents={deletedAgents}
              projectAgents={lists.projectAgents}
              activeProject={conversationProject}
              projects={projects.projects}
              patchInference={projects.patchInference}
              activeProjectId={conversationProjectId}
              onMoveProject={activeThreadId ? () => projects.move.open([activeThreadId]) : undefined}
              agentScope={activeKind === 'dm' ? activeAgentScope : null}
              moveDisabledReason={activeRunning ? MOVE_RUNNING_REASON : null}
              projectMarks={projects.projectMarks}
              connecting={projects.connecting}
              rpcAvailable={projects.rpcAvailable}
              toolsEnabled={ids.toolsEnabled}
              onToolsEnabledChange={ids.setToolsEnabled}
              onMakeChannel={rooms.make.show}
              onRenameChannel={activeChannel ? () => rooms.rename.show(activeChannel) : undefined}
              onDeleteChannel={activeChannel ? () => rooms.remove.show(activeChannel) : undefined}
              onDeleteChat={
                activeThread?.failed && !activeRunning
                  ? () => setDeletingChat({ id: activeThread.id, title: activeThread.title })
                  : undefined
              }
              startedAt={activeThread?.createdAt ?? null}
              source={activeThread?.source ?? null}
              onNewChat={() => void newHermesChat()}
              onOpenAgentDm={() =>
                // A side chat's button opens the thread it came from, even when the agent has
                // since left that project.
                void (activeAgentThreadScope === undefined
                  ? openAgentThread(activeAgentSlug)
                  : openDmIn(activeAgentSlug, activeAgentThreadScope))
              }
              onOpenTask={openTask}
              onBranch={(request) => void nav.branch(request, activeAgentSlug)}
              branchedFrom={nav.branchedFrom}
              {...nav.handoff}
              dmTabs={
                activeKind === 'dm'
                  ? { active: dmTab, count: activeAgentMentions.length, onChange: setDmTab }
                  : null
              }
              onAddAgentToChannel={rooms.showAddTo}
              onAddChannelMember={
                activeChannel
                  ? (slug) => rooms.changeMember('add', activeChannel.id, slug)
                  : undefined
              }
              onSelectProject={(id) => void projects.handleDraftProject(id)}
              onClearProject={() => void projects.handleDraftProject(null)}
              onNewProject={projects.newProject.pick}
              onAddCodingFolder={railProject ? sources.addFolder.show : projects.newProject.pick}
              onCreateAgentFromDraft={agentSheets.createFromDraft}
              onEditAgentDraft={agentSheets.editDraft}
              onApplySoulDraft={applySoulDraft}
              onReviewSoulDraft={agentSheets.soul.open}
              onShareToCircle={circles.length ? setShareDraft : undefined}
              onCheckReply={writingCheck.request}
              onCheckProjectFile={(projectId, relativePath) =>
                void writingCheck.checkFile(projectId, relativePath)
              }
              onOpenProjectFile={openProjectFile}
              composerInsert={composerInsert}
              onChatFilesChange={setChatFiles}
            />
          </HermesChatRuntimeProvider>
        )}
      </main>
      </LeftPanel>

      {/* The board needs the inspector's width for its columns. */}
      {inspector.open && inspector.overlay ? (
        <div className="wb-insp-scrim" aria-hidden="true" onClick={() => inspector.setOpen(false)} />
      ) : null}
      {inspector.open ? (
        <RightInspector
          overlay={inspector.overlay}
          onClose={() => inspector.setOpen(false)}
          details={shownDetails}
          onBack={panelDetails.back}
          whosHere={
            <WhosHere
              agents={agents}
              channels={channels}
              threads={threads}
              standingDmByAgent={standingDmByAgent}
              projectThreadsByAgent={lists.projectThreadsByAgent}
              projectId={activeProjectId}
              scopeName={railProject?.name ?? 'Home'}
              activeThreadId={centerMode === 'conversation' ? activeThreadId : null}
              sameChat={sameChat}
              onOpenAgent={(slug) => void openAgentThread(slug)}
              onOpenMainAgent={() => void newHermesChat()}
              onOpenChannel={(channel) => void openChannel(channel)}
              onOpenThread={(id) => void openThread(id)}
              onNewChannel={rooms.create.show}
              onNewAgent={agentSheets.newAgent}
              onOpenRoster={() => agentSheets.roster.show('roster')}
              membership={lists.projectAgents}
              projects={projects.projects}
              onAddAgent={addAgentToProject}
              onShowDetails={panelDetails.open}
            />
          }
          agents={agents}
          onAddToChannel={rooms.showAddTo}
          onEditAgent={agentSheets.startEdit}
          onEditSoul={(agent) => agentSheets.soul.open(agent.slug)}
          soulSeq={agentSheets.soul.seq}
          onAddMember={(channelId, slug) => void rooms.changeMember('add', channelId, slug)}
          onRemoveMember={(channelId, slug) => void rooms.changeMember('remove', channelId, slug)}
          onRenameChannel={rooms.rename.show}
          onDeleteChannel={rooms.remove.show}
          onShowCheckedReply={writingCheck.showReply}
          onRecheckFile={(file) => void writingCheck.checkFile(file.projectId, file.relativePath)}
        />
      ) : null}

      {searchOpen ? (
        <SearchPalette
          onClose={() => setSearchOpen(false)}
          threads={threads}
          agents={agents}
          projects={projects.projects}
          scopeOf={scopeOf}
          currentProjectId={activeProjectId}
          mentionsUnseen={lists.mentionsUnseen}
          searchFiles={hostFolders}
          onOpenConversation={(id) => void openThread(id)}
          onOpenAgent={(slug) => void openAgentThread(slug)}
          onOpenFile={openFoundFile}
          onGoTo={goTo}
        />
      ) : null}
      <AgentRosterSheet
        open={agentSheets.roster.open && !agentSheets.create.open && !rooms.create.open}
        mode={agentSheets.roster.mode}
        agents={agents}
        onClose={agentSheets.roster.close}
        onNewAgent={agentSheets.roster.newAgent}
        onOpenDm={agentSheets.roster.openDm}
        onAddToChannel={(slug) => {
          const agent = agents.find((a) => a.slug === slug);
          if (agent) rooms.showAddTo(agent);
        }}
        onEditAgent={(slug) => {
          const agent = agents.find((a) => a.slug === slug);
          if (agent) agentSheets.startEdit(agent);
        }}
      />
      {removingAgent ? (
        <AgentDeleteSheet
          agent={removingAgent}
          channelCount={removingRooms.length}
          projectCount={
            projects.projects.filter((p) => agentInProject(lists.projectAgents, p, removingAgent, agents)).length
          }
          replyRunning={
            runningTurns.some((t) => t.agentSlug === removingAgent.slug) ||
            removingRooms.some((c) => findRunningTurn(runningTurns, c.sessionId, sameChat) !== null)
          }
          busy={removing.busy}
          error={removing.error}
          onCancel={removing.cancel}
          onDelete={removing.submit}
        />
      ) : null}
      <AgentCreateSheet
        open={agentSheets.create.open}
        mode={agentSheets.create.mode}
        busy={agentSheets.create.busy}
        starting={agentSheets.create.starting}
        error={agentSheets.create.error}
        initialValues={agentSheets.create.initialValues}
        onCancel={agentSheets.create.cancel}
        onCreate={agentSheets.create.submit}
      />
      {soulAgent ? (
        <SoulSheet
          key={soulAgent.slug}
          agent={soulAgent}
          initialText={agentSheets.soul.target?.initialText}
          onClose={agentSheets.soul.close}
          onSaved={agentSheets.soul.saved}
        />
      ) : null}
      <ChannelCreateSheet
        open={rooms.create.open}
        busy={rooms.create.busy}
        error={rooms.create.error}
        agents={agents}
        onCancel={rooms.create.cancel}
        onCreate={rooms.create.submit}
      />
      <MakeChannelSheet
        open={rooms.make.open}
        builtinName={builtinAgentName(agents)}
        busy={rooms.make.busy}
        error={rooms.make.error}
        onCancel={rooms.make.cancel}
        onCreate={rooms.make.submit}
      />
      <ChannelRenameSheet
        open={rooms.rename.channel !== null}
        channel={rooms.rename.channel}
        busy={rooms.rename.busy}
        error={rooms.rename.error}
        onCancel={rooms.rename.cancel}
        onRename={rooms.rename.submit}
      />
      <ChannelDeleteSheet
        open={rooms.remove.channel !== null}
        channel={rooms.remove.channel}
        projectName={
          projects.projects.find((p) => p.id === rooms.remove.channel?.projectId)?.name ??
          'Home'
        }
        busy={rooms.remove.busy}
        error={rooms.remove.error}
        onCancel={rooms.remove.cancel}
        onDelete={rooms.remove.submit}
      />
      <FailedChatDeleteSheet
        title={deletingChat?.title ?? null}
        onCancel={() => setDeletingChat(null)}
        onDelete={() => {
          if (deletingChat) void nav.deleteFailedChat(deletingChat.id);
          setDeletingChat(null);
        }}
      />
      <AddToChannelSheet
        open={rooms.addTo.open}
        agent={rooms.addTo.agent}
        channels={channels}
        busy={rooms.addTo.busy}
        error={rooms.addTo.error}
        onCancel={rooms.addTo.cancel}
        onAdd={rooms.addTo.submit}
      />
      <EmptyProjectSheet
        open={projects.emptyProject.open}
        busy={projects.emptyProject.busy}
        error={projects.emptyProject.error}
        onCreate={projects.emptyProject.create}
        onCancel={projects.emptyProject.cancel}
      />
      <MoveProjectSheet
        target={projects.move.target}
        projects={projects.projects}
        agentName={projects.move.agentName}
        busy={projects.move.busy}
        error={projects.move.error}
        onMove={projects.move.move}
        onCancel={projects.move.cancel}
      />
      {projects.projectToast ? (
        <div className="wb-toast is-screen" role="status">
          {projects.projectToast.text}
          {projects.projectToast.moves?.length ? (
            <button type="button" onClick={() => void projects.undoMove()}>
              Undo
            </button>
          ) : projects.projectToast.undo ? (
            <button type="button" onClick={projects.projectToast.undo}>
              Undo
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => projects.setProjectToast(null)}
          >
            ✕
          </button>
        </div>
      ) : null}
      <ShareToCircleSheet
        draft={shareDraft}
        circles={circles}
        channels={circleChannels}
        onClose={() => setShareDraft(null)}
        onShared={(target) => {
          setShareDraft(null);
          setSharedTo(target);
        }}
      />
      {sharedTo ? (
        <div className="wb-toast is-screen" role="status">
          Shared to {sharedTo.circleName} · {sharedTo.channelName}
          <button
            type="button"
            onClick={() => {
              setSharedTo(null);
              openCircle(sharedTo.circleKey, sharedTo.channel);
            }}
          >
            Open
          </button>
          <button type="button" aria-label="Dismiss" onClick={() => setSharedTo(null)}>
            ✕
          </button>
        </div>
      ) : null}
      <AddFolderSheet
        open={sources.addFolder.open}
        busy={sources.addFolder.busy}
        error={sources.addFolder.error}
        projectName={railProject?.name ?? 'this project'}
        managed={sources.addFolder.managed}
        command={sources.addFolder.command}
        onCancel={sources.addFolder.cancel}
        onReference={sources.addFolder.reference}
        onCode={sources.addFolder.code}
        onCreateFolder={sources.addFolder.createFolder}
      />
      <NewProjectSheet
        folder={projects.newProject.folder}
        managed={codingFolders.managed}
        busy={projects.newProject.busy}
        error={projects.newProject.error}
        steps={projects.newProject.steps}
        codingBusy={projects.newProject.codingBusy}
        codingError={projects.newProject.codingError}
        waiting={projects.newProject.waiting}
        resumed={projects.newProject.resumed}
        onCreate={projects.newProject.create}
        onCancel={projects.newProject.cancel}
        onGiveUp={projects.newProject.giveUp}
      />
    </div>
    </InspectorToggleProvider>
    </WaitingProvider>
    </ScopeProvider>
  );
};
