import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import { BUILTIN_ASSISTANT_SLUG, type AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { builtinAgentName } from '../../../shared/hermesAgentIdentity';
import { HermesChatRuntimeProvider, type SentElsewhere } from '../chat/HermesChatRuntimeProvider';
import { WorkbenchThread } from '../chat/WorkbenchThread';
import { useChatListRefresh } from '../chat/chatListRefresh';
import { conversationTitle } from '../chat/conversationKinds';
import { keepIfEqual } from '../chat/useChatLists';
import { defaultThreadId, useOpenChatIds } from '../chat/useOpenChatIds';
import { agentChats, panelChatNow, setPanelChat, usePanelChat } from './agentPanelChat';
import { THIS_HOST } from '../../host/wording';
import { Button } from '@boundaryapp/ui/button';
import { NativeSelect } from '@boundaryapp/ui/native-select';
import { errorText } from '../../../shared/utils/errorText';
import './agentPanel.css';

const noop = (): void => undefined;

interface PanelLists {
  threads: HermesChatThreadSummary[];
  agents: AgentProfile[];
  projects: HermesProjectRecord[];
  connecting: boolean;
  rpcAvailable: boolean;
  /** The first chat list has arrived. */
  loaded: boolean;
}

const listThreads = () => window.electronAPI.hermesChat.listThreads();
const listAgents = () => window.electronAPI.agents.list();

/**
 * The agent's chats, the agents and the projects, read again when Chat reads its lists (once a
 * burst of sessions changes settles, the agents when one changes, the chats on the fallback
 * poll). A failed list keeps the last one; an unchanged one keeps its object.
 */
function usePanelLists(): [PanelLists, (thread: HermesChatThreadSummary) => void] {
  const [lists, setLists] = useState<PanelLists>({
    threads: [],
    agents: [],
    projects: [],
    connecting: false,
    rpcAvailable: true,
    loaded: false,
  });
  const applyThreads = useCallback((threads: Awaited<ReturnType<typeof listThreads>>) => {
    if (!threads.success) return;
    setLists((prev) => {
      const next = keepIfEqual(threads.threads)(prev.threads);
      return next === prev.threads && prev.loaded ? prev : { ...prev, threads: next, loaded: true };
    });
  }, []);
  const applyAgents = useCallback((agents: Awaited<ReturnType<typeof listAgents>>) => {
    if (!agents.success) return;
    setLists((prev) => {
      const next = keepIfEqual(agents.agents)(prev.agents);
      return next === prev.agents ? prev : { ...prev, agents: next };
    });
  }, []);
  const load = useCallback(async () => {
    try {
      const [threads, agents, projects] = await Promise.all([
        listThreads(),
        listAgents(),
        window.electronAPI.projects.list(),
      ]);
      applyThreads(threads);
      applyAgents(agents);
      if (projects.success) {
        setLists((prev) => {
          const next = keepIfEqual(projects.projects)(prev.projects);
          const connecting = Boolean(projects.connecting);
          const rpcAvailable = projects.rpcAvailable !== false;
          return next === prev.projects && connecting === prev.connecting && rpcAvailable === prev.rpcAvailable
            ? prev
            : { ...prev, projects: next, connecting, rpcAvailable };
        });
      }
    } catch {
      // The lists stay as they were; the next refresh reads them again.
    }
  }, [applyThreads, applyAgents]);
  useEffect(() => {
    void load();
  }, [load]);
  const reloadLists = useCallback((): void => {
    void load();
  }, [load]);
  const reloadAgents = useCallback(() => {
    void Promise.resolve().then(listAgents).then(applyAgents).catch((): void => undefined);
  }, [applyAgents]);
  const reloadThreads = useCallback(() => {
    void Promise.resolve().then(listThreads).then(applyThreads).catch((): void => undefined);
  }, [applyThreads]);
  useChatListRefresh({ reloadLists, reloadAgents, reloadThreads });
  const addThread = useCallback(
    (thread: HermesChatThreadSummary) =>
      setLists((prev) => ({ ...prev, threads: [thread, ...prev.threads.filter((t) => t.id !== thread.id)] })),
    []
  );
  return [lists, addThread];
}

/**
 * The built-in agent's chat in a 384-pixel panel (ADR 0058 §7, agent window spec decisions 5
 * and 6): a picker of the agent's chats with **New chat**, the privacy line, and the same
 * thread and composer Chat shows, laid out compact. The desktop panel's Agent tab, and 0052's
 * in-window window, draw it.
 */
export const AgentChatPanel: React.FC<{
  /** Opens `chatId` in the app window; a prompt too wide for the panel offers it. */
  onExpand: (chatId: string | null) => void;
  /** The text of the link that prompt shows; the desktop panel's default names the app window. */
  expandLabel?: string;
}> = ({ onExpand, expandLabel }) => {
  const [lists, addThread] = usePanelLists();
  const chatId = usePanelChat();
  const [error, setError] = useState<string | null>(null);
  // The stored chat this panel last showed or set. Closing the panel leaves it as it was, while a
  // reopened panel moves the store on.
  const shownRef = useRef(chatId);
  shownRef.current = chatId;
  const showChat = useCallback((id: string | null) => {
    shownRef.current = id;
    setPanelChat(id);
  }, []);
  // Hermes can run a chat under another id than the one lists give. The panel stores the
  // listed id, and hands the runtime the id it runs under so a streaming turn isn't remounted.
  const { openId: sessionId, openIdRef, sameChat, adoptResolvedId, toolsEnabled, setToolsEnabled } = useOpenChatIds({
    id: chatId,
    set: showChat,
    keeps: 'listed',
  });
  // The panel's picker lists threads as they are; there is no row to rename. A send can be
  // answered after this panel closed, so the store says whether its chat is still the open one.
  const onSessionResolved = useCallback(
    (resolvedId: string, storedId?: string, elsewhere?: SentElsewhere) =>
      adoptResolvedId(
        resolvedId,
        noop,
        storedId,
        elsewhere ?? (panelChatNow() === shownRef.current ? undefined : { from: openIdRef.current })
      ),
    [adoptResolvedId, openIdRef]
  );

  // The first list lands the panel: the chat it last showed while it is still one of the
  // agent's chats, else the agent's newest.
  const { loaded, threads } = lists;
  useEffect(() => {
    if (!loaded) return;
    const stored = panelChatNow();
    setPanelChat(defaultThreadId(agentChats(threads), [], stored ? { kind: 'hermes', id: stored } : null));
    // Only the first: later lists keep the open chat, even one a send has just renamed.
  }, [loaded]);

  const chats = useMemo(() => agentChats(lists.threads), [lists.threads]);
  const thread = lists.threads.find((t) => t.id === chatId) ?? null;
  const title = thread ? conversationTitle(thread, lists.agents) : 'New chat';
  const agent = lists.agents.find((a) => a.builtIn) ?? null;
  const name = agent?.displayName ?? builtinAgentName(lists.agents);
  const projectName = (id: string | null | undefined) =>
    lists.projects.find((p) => p.id === id)?.name ?? 'Home';
  const projectId = thread?.projectId ?? null;
  const project = lists.projects.find((p) => p.id === projectId) ?? null;

  const newChat = async () => {
    setError(null);
    try {
      const result = await window.electronAPI.hermesChat.createHermesChat({ projectId });
      if (!result.success || !result.thread) {
        setError(result.error ?? 'Could not start a chat.');
        return;
      }
      addThread(result.thread);
      setPanelChat(result.thread.id);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const compact = useMemo(
    () => ({ placeholder: `Ask ${name} · only you see this`, onOpenInWindow: () => onExpand(chatId), openLabel: expandLabel }),
    [name, onExpand, chatId, expandLabel]
  );

  return (
    <div className="wb-agent-panel">
      <div className="wb-agent-panel-bar">
        <NativeSelect
          size="sm"
          className="wb-agent-panel-picker"
          aria-label="Chat"
          value={chatId ?? ''}
          onChange={(event) => setPanelChat(event.target.value || null)}
        >
          {chatId && !chats.some((c) => c.id === chatId) ? <option value={chatId}>{title}</option> : null}
          {chats.length === 0 && !chatId ? <option value="">New chat</option> : null}
          {chats.map((c) => (
            <option key={c.id} value={c.id}>
              {`${conversationTitle(c, lists.agents)} · ${projectName(c.projectId)}`}
            </option>
          ))}
        </NativeSelect>
        <Button variant="secondary" size="sm" type="button" onClick={() => void newChat()}>
          New chat
        </Button>
      </div>
      <p className="wb-agent-panel-privacy">Only you and {name} see this. It stays on {THIS_HOST}.</p>
      {error ? (
        <p className="wb-agent-panel-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wb-agent-panel-thread">
        <HermesChatRuntimeProvider
          sessionId={sessionId}
          // Named as Chat names it: views share a chat's runtime only when they agree on the agent.
          agentSlug={thread?.agentSlug ?? BUILTIN_ASSISTANT_SLUG}
          toolsEnabled={toolsEnabled}
          onSessionResolved={onSessionResolved}
          sameChat={sameChat}
        >
          <WorkbenchThread
            sessionId={sessionId}
            sameChat={sameChat}
            threadTitle={title}
            agent={agent}
            kind="hermes"
            agents={lists.agents}
            activeProject={project}
            projects={lists.projects}
            activeProjectId={projectId}
            connecting={lists.connecting}
            rpcAvailable={lists.rpcAvailable}
            toolsEnabled={toolsEnabled}
            onToolsEnabledChange={setToolsEnabled}
            onSelectProject={noop}
            onClearProject={noop}
            onNewProject={noop}
            startedAt={thread?.createdAt ?? null}
            source={thread?.source ?? null}
            compact={compact}
          />
        </HermesChatRuntimeProvider>
      </div>
    </div>
  );
};
