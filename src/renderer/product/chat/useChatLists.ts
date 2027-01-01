import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type { AgentProfile, DeletedAgent } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord, HermesMentionRecord } from '../../../shared/types/hermesChannelTypes';
import { errorText } from '../../../shared/utils/errorText';
import { useChatListRefresh } from './chatListRefresh';
import type { ChatScreenSnapshot } from './chatScreenCache';
import type { ChatIds } from './useChatIds';
import { identitySameChat, type SameChat } from './chatIdentity';
import { mentionCounted } from './waitingModel';
import type { ProjectAgentMembership } from '../../../shared/projectAgents';

/**
 * IPC always hands back fresh objects, so a refresh with unchanged data would
 * still re-render the whole screen. Keep the previous value when it is equal.
 */
export function keepIfEqual<T>(next: T): (prev: T) => T {
  const nextJson = JSON.stringify(next);
  return (prev) => (JSON.stringify(prev) === nextJson ? prev : next);
}

/**
 * A refreshed list can miss the open chat (a new chat Hermes doesn't list until it has a
 * message). Keep the open one so its project chip still has a chat to file (ADR 0024 §5).
 * The list may hold the open chat under its stored id while it is open under a runtime id;
 * `sameChat` sees through that, so the chat isn't added a second time.
 */
export function keepOpenThread(
  next: HermesChatThreadSummary[],
  prev: HermesChatThreadSummary[],
  openId: string | null,
  sameChat: SameChat = identitySameChat
): HermesChatThreadSummary[] {
  if (!openId || next.some((t) => sameChat(t.id, openId))) return next;
  const open = prev.find((t) => t.id === openId);
  return open ? [open, ...next] : next;
}

type AgentsListResult = Awaited<ReturnType<typeof window.electronAPI.agents.list>>;

/**
 * The chat screen's lists: chats, agents and their standing DMs, rooms and mentions. Seeded
 * from the last snapshot, loaded on mount (which also picks where to land), and loaded again
 * when main says sessions changed.
 */
export function useChatLists(
  cached: ChatScreenSnapshot | null,
  ids: Pick<ChatIds, 'activeThreadIdRef' | 'sameChatRef' | 'land'>
) {
  const [threads, setThreads] = useState<HermesChatThreadSummary[]>(cached?.threads ?? []);
  const [threadError, setThreadError] = useState<string | null>(null);
  // A rail seeded from the snapshot stays as it is until the new lists arrive.
  const [loadingThreads, setLoadingThreads] = useState(!cached);
  const [agents, setAgents] = useState<AgentProfile[]>(cached?.agents ?? []);
  const [standingDmByAgent, setStandingDmByAgent] = useState<Record<string, string | null>>(
    cached?.standingDmByAgent ?? {}
  );
  // Each agent's thread in a project (quiet start decision 9); `standingDmByAgent` is Home's.
  const [projectThreadsByAgent, setProjectThreadsByAgent] = useState<
    Record<string, Record<string, string | null>>
  >(cached?.projectThreadsByAgent ?? {});
  const [orchestratorSlug, setOrchestratorSlug] = useState<string | null>(
    cached?.orchestratorSlug ?? null
  );
  // Null until main answers: until then every agent counts as in every project.
  const [projectAgents, setProjectAgents] = useState<ProjectAgentMembership | null>(
    cached?.projectAgents ?? null
  );
  const [deletedAgents, setDeletedAgents] = useState<DeletedAgent[]>(cached?.deletedAgents ?? []);
  const [channels, setChannels] = useState<ChannelRecord[]>(cached?.channels ?? []);
  const [mentions, setMentions] = useState<HermesMentionRecord[]>(cached?.mentions ?? []);
  const [mentionsLoading, setMentionsLoading] = useState(false);
  const mentionsEmptyRef = useRef(mentions.length === 0);
  mentionsEmptyRef.current = mentions.length === 0;
  const { activeThreadIdRef, sameChatRef, land } = ids;

  // Counts the changes made here to the chats and rooms. A list main read before one of them
  // would undo it (a new channel would vanish until the next refresh), so it is read again.
  const editsRef = useRef(0);
  const editThreads = useCallback<Dispatch<SetStateAction<HermesChatThreadSummary[]>>>((next) => {
    editsRef.current += 1;
    setThreads(next);
  }, []);
  const editChannels = useCallback<Dispatch<SetStateAction<ChannelRecord[]>>>((next) => {
    editsRef.current += 1;
    setChannels(next);
  }, []);
  /** What `read` answers with no change made here while it ran. */
  const readSettled = useCallback(async <T,>(read: () => Promise<T>): Promise<T> => {
    for (;;) {
      const edits = editsRef.current;
      const result = await read();
      if (edits === editsRef.current) return result;
    }
  }, []);

  const applyAgents = useCallback((result: AgentsListResult) => {
    if (!result.success) return;
    setAgents(keepIfEqual(result.agents));
    setStandingDmByAgent(keepIfEqual(result.standingDmByAgent));
    setProjectThreadsByAgent(keepIfEqual(result.projectThreadsByAgent ?? {}));
    setOrchestratorSlug(result.orchestratorSlug ?? null);
    setDeletedAgents(keepIfEqual(result.deletedAgents ?? []));
    if (result.projectAgents) setProjectAgents(keepIfEqual(result.projectAgents));
  }, []);

  const applyThreads = useCallback(
    (next: HermesChatThreadSummary[]) =>
      setThreads((prev) =>
        keepIfEqual(keepOpenThread(next, prev, activeThreadIdRef.current, sameChatRef.current))(
          prev
        )
      ),
    [activeThreadIdRef, sameChatRef]
  );

  const refreshAgents = useCallback(async () => {
    try {
      const result = await window.electronAPI.agents.list();
      applyAgents(result);
      return result.success ? result : undefined;
    } catch {
      return null;
    }
  }, [applyAgents]);

  const refreshMentions = useCallback(async () => {
    // "Loading…" only when there is nothing to show yet.
    const showLoading = mentionsEmptyRef.current;
    if (showLoading) setMentionsLoading(true);
    try {
      const result = await window.electronAPI.hermesChat.listMentions();
      if (result.success) setMentions(keepIfEqual(result.mentions));
    } catch {
      /* keep the last list */
    } finally {
      if (showLoading) setMentionsLoading(false);
    }
  }, []);

  /**
   * Lists chats, agents and rooms, then mentions (a room turn ending fires sessions.changed,
   * and new replies may be new mentions). A failed list keeps the last one. Only the mount
   * load lands (`land`) and reports a failed chat list; later loads leave the open chat as it
   * is, including none.
   */
  const loadLists = useCallback(
    async ({ land: landing = false }: { land?: boolean } = {}) => {
      if (landing) setThreadError(null);
      try {
        const [threadResult, agentResult, channelResult] = await readSettled(() =>
          Promise.all([
            window.electronAPI.hermesChat.listThreads(),
            window.electronAPI.agents.list(),
            window.electronAPI.channels.list(),
          ])
        );
        applyAgents(agentResult);
        if (channelResult.success) setChannels(keepIfEqual(channelResult.channels));
        if (threadResult.success) {
          applyThreads(threadResult.threads);
          if (landing) {
            land(
              threadResult.threads,
              channelResult.success ? channelResult.channels : [],
              channelResult.success ? channelResult.lastOpened : null
            );
          }
        } else if (landing) {
          setThreadError(threadResult.error ?? 'Could not load chats.');
        }
      } catch (err) {
        if (landing) setThreadError(errorText(err));
      } finally {
        if (landing) setLoadingThreads(false);
      }
      void refreshMentions();
    },
    [applyAgents, applyThreads, land, readSettled, refreshMentions]
  );

  useEffect(() => {
    void loadLists({ land: true });
  }, [loadLists]);

  const reloadLists = useCallback((): void => {
    void loadLists();
  }, [loadLists]);
  const reloadAgents = useCallback((): void => {
    void refreshAgents();
  }, [refreshAgents]);
  const reloadThreads = useCallback(() => {
    void readSettled(() => window.electronAPI.hermesChat.listThreads())
      .then((result) => {
        if (result.success) applyThreads(result.threads);
      })
      .catch((): undefined => undefined);
  }, [applyThreads, readSettled]);
  useChatListRefresh({ reloadLists, reloadAgents, reloadThreads });

  // Replies counted on the rail: unseen, and newer than the last time Mentions was opened.
  const [mentionsMarkedAt, setMentionsMarkedAt] = useState(0);
  const mentionsCounted = useMemo(
    () => mentions.filter((m) => mentionCounted(m, mentionsMarkedAt)),
    [mentions, mentionsMarkedAt]
  );
  const mentionsUnseen = mentionsCounted.length;
  /**
   * Mentions was opened: the rail count clears; the cards keep their pills for this visit. If
   * main can't store that, the count still clears here and comes back on the next launch.
   */
  const markMentionsSeen = useCallback(async () => {
    await refreshMentions();
    await window.electronAPI.hermesChat.markMentionsSeen().catch((): void => undefined);
    setMentionsMarkedAt(Date.now());
  }, [refreshMentions]);

  /** The open chat now runs under a runtime id: its row follows. */
  const renameThread = useCallback((from: string, to: string) => {
    setThreads((prev) => {
      const existing = prev.find((t) => t.id === from);
      if (!existing) return prev;
      return [{ ...existing, id: to }, ...prev.filter((t) => t.id !== from && t.id !== to)];
    });
  }, []);

  return {
    threads,
    setThreads: editThreads,
    threadError,
    setThreadError,
    loadingThreads,
    agents,
    deletedAgents,
    standingDmByAgent,
    setStandingDmByAgent,
    projectThreadsByAgent,
    setProjectThreadsByAgent,
    orchestratorSlug,
    projectAgents,
    setProjectAgents,
    channels,
    setChannels: editChannels,
    mentions,
    mentionsLoading,
    mentionsUnseen,
    /** The replies the count counts, for the waiting marks on their channels. */
    mentionsCounted,
    refreshAgents,
    refreshMentions,
    markMentionsSeen,
    renameThread,
  };
}

export type ChatLists = ReturnType<typeof useChatLists>;
