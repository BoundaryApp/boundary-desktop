import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { identitySameChat, type SameChat } from './chatIdentity';
import { AssistantRuntimeProvider, type ChatModelAdapter } from '@assistant-ui/react';
import { createHermesChatModelAdapter, type InferenceSendHandlers } from './hermesChatModelAdapter';
import type { HermesChatMessage } from '../../../shared/types/hermesChat';
import type { ServerPath } from './serverPath';
import { toServerEntries, toThreadMessage } from './chatHistoryMessages';
import { findRunningTurn, isOwnedRunningTurn, useRunningTurns } from './runningTurns';
import { useHostedChatRuntime, type ChatRuntimeCore } from './chatRuntimeHost';
import { ChatAdoptionContext, type IsAdoption } from './useOnChatSwitch';
import {
  chatLoadedState,
  initialChatState,
  nextChatState,
  reloadChatState,
  type ChatAdoption,
} from './chatState';

const ServerPathContext = createContext<ServerPath | null>(null);

/**
 * True from the moment a turn this screen did not stream ends until its reply has been
 * loaded, so the transcript does not call the turn unanswered in between.
 */
const HistoryRefreshingContext = createContext(false);

export function useHistoryRefreshing(): boolean {
  return useContext(HistoryRefreshingContext);
}

/** What Hermes holds for the open chat; null outside a Hermes chat runtime. */
export function useServerPath(): ServerPath | null {
  return useContext(ServerPathContext);
}

/** Reads the screen's current send handlers; registered once per mounted thread. */
type GetSendHandlers = () => InferenceSendHandlers;

const InferenceSendContext = createContext<{
  register: (get: GetSendHandlers) => () => void;
} | null>(null);

export function useInferenceSendHandlers(handlers: InferenceSendHandlers): void {
  const ctx = useContext(InferenceSendContext);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  useEffect(() => ctx?.register(() => handlersRef.current), [ctx]);
}

interface HermesChatRuntimeProviderProps {
  sessionId: string | null;
  agentSlug?: string | null;
  toolsEnabled?: boolean;
  onSessionResolved?: (sessionId: string, storedId?: string) => void;
  /** Whether two ids name the same chat (a runtime id and its stored id). */
  sameChat?: SameChat;
  children: React.ReactNode;
}

export const HermesChatRuntimeProvider: React.FC<HermesChatRuntimeProviderProps> = ({
  sessionId,
  agentSlug = null,
  toolsEnabled = true,
  onSessionResolved,
  sameChat = identitySameChat,
  children,
}) => {
  // An empty id is a new chat too.
  const chatId = sessionId || null;
  const [state, setState] = useState(() => initialChatState(chatId));
  // Owned by the mounted runtime (HermesChatRuntimeInner); the adapter reads it per run.
  const serverPathRef = useRef<ServerPath | null>(null);
  // Set when a send hands back this chat's real session id (a DM's placeholder or a new
  // chat with no id gets one on its first send), so the id change is adopted in place.
  const adoptedRef = useRef<ChatAdoption | null>(null);
  // The last adoption, kept after the switch has been adopted: the thread's per-chat
  // state reads it to tell adoption from a switch (useOnChatSwitch).
  const lastAdoptionRef = useRef<ChatAdoption | null>(null);
  const isAdoption = useCallback<IsAdoption>((from, to) => {
    const last = lastAdoptionRef.current;
    return last !== null && last.from === from && last.to === to;
  }, []);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // Moved to the new chat during render, so a switch never mounts the runtime with the
  // old chat's history (that would seed the new runtime and its server path with the
  // wrong messages and spend one-shot props such as a branch draft).
  const chat = nextChatState(state, chatId, adoptedRef.current);
  if (chat !== state) setState(chat);
  const toolsEnabledRef = useRef(toolsEnabled);
  toolsEnabledRef.current = toolsEnabled;
  const agentSlugRef = useRef(agentSlug);
  agentSlugRef.current = agentSlug;
  const onSessionResolvedRef = useRef(onSessionResolved);
  onSessionResolvedRef.current = onSessionResolved;
  const sendHandlersRef = useRef<GetSendHandlers | null>(null);

  const register = useCallback((get: GetSendHandlers) => {
    sendHandlersRef.current = get;
    return () => {
      if (sendHandlersRef.current === get) {
        sendHandlersRef.current = null;
      }
    };
  }, []);

  // A turn left running when this chat was closed: once it ends, load its reply. Turns
  // this screen streams itself already show their reply and are skipped.
  const runningTurn = findRunningTurn(useRunningTurns(), sessionId, sameChat);
  const watchedRef = useRef<{ chat: string | null; requestId: string | null }>({
    chat: null,
    requestId: null,
  });
  useEffect(() => {
    const prev = watchedRef.current;
    const requestId = runningTurn?.requestId ?? null;
    watchedRef.current = { chat: sessionId ?? null, requestId };
    if (prev.chat !== (sessionId ?? null) || !prev.requestId || prev.requestId === requestId) {
      return;
    }
    if (!isOwnedRunningTurn(prev.requestId)) {
      setState(reloadChatState);
    }
  }, [sessionId, runningTurn?.requestId]);

  useEffect(() => {
    adoptedRef.current = null;
  }, [chatId]);

  const { load, status } = chat;
  useEffect(() => {
    if (!chatId || status === 'ready') return;
    let cancelled = false;
    void (async () => {
      let messages: HermesChatMessage[] | null = null;
      try {
        const result = await window.electronAPI.hermesChat.getHistory({ sessionId: chatId });
        if (cancelled) return;
        if (result.sessionId && result.sessionId !== chatId && onSessionResolvedRef.current) {
          onSessionResolvedRef.current(result.sessionId);
        }
        // A branch's copied messages lost their times and tool rows when Hermes seeded
        // them; show neither rather than the moment of branching or "No tools used".
        const seeded = result.branch?.seededCount ?? 0;
        if (result.success) {
          messages = result.messages.map((m, i) =>
            i < seeded ? { ...m, timestamp: undefined, toolCount: undefined } : m
          );
        }
      } catch {
        // A first load shows an empty chat; an in-place reload keeps what is on screen.
      }
      if (!cancelled) setState((s) => chatLoadedState(s, chatId, load, messages));
    })();

    return () => {
      cancelled = true;
    };
  }, [chatId, load, status]);

  const adapter = useMemo<ChatModelAdapter>(
    () =>
      createHermesChatModelAdapter(() => sessionId, {
        getToolsEnabled: () => toolsEnabledRef.current,
        getAgentSlug: () => agentSlugRef.current,
        onSessionResolved: (id, storedId) => {
          const from = sessionIdRef.current;
          if (from !== id) {
            adoptedRef.current = { from, to: id };
            lastAdoptionRef.current = { from, to: id };
          }
          onSessionResolvedRef.current?.(id, storedId);
        },
        getSendHandlers: () => sendHandlersRef.current?.() ?? null,
        getServerPath: () => serverPathRef.current,
      }),
    [sessionId]
  );

  const sendContext = useMemo(() => ({ register }), [register]);

  if (chat.status === 'loading') {
    return <LoadingChat />;
  }

  return (
    <InferenceSendContext.Provider value={sendContext}>
      <ChatAdoptionContext.Provider value={isAdoption}>
        <HistoryRefreshingContext.Provider value={chat.status === 'refreshing'}>
          <HermesChatRuntimeInner
            key={`${chat.mountKey}:${agentSlug ?? ''}`}
            adapter={adapter}
            history={chat.history}
            refreshed={chat.refreshed}
            serverPathRef={serverPathRef}
            ids={[chat.mountKey === 'none' ? null : chat.mountKey, sessionId]}
            agentSlug={agentSlug}
            sameChat={sameChat}
          >
            {children}
          </HermesChatRuntimeInner>
        </HistoryRefreshingContext.Provider>
      </ChatAdoptionContext.Provider>
    </InferenceSendContext.Provider>
  );
};

/** The runtime for the open chat: the host's, shared with any other view of the same chat. */
const HermesChatRuntimeInner: React.FC<{
  adapter: ChatModelAdapter;
  history?: HermesChatMessage[];
  /** A newer copy of this chat's history (a background turn ended); applied in place. */
  refreshed: HermesChatMessage[] | null;
  serverPathRef: React.MutableRefObject<ServerPath | null>;
  ids: (string | null)[];
  agentSlug: string | null;
  sameChat: SameChat;
  children: React.ReactNode;
}> = ({ adapter, history, refreshed, serverPathRef, ids, agentSlug, sameChat, children }) => {
  const core = useHostedChatRuntime({ ids, agentSlug, history, adapter, sameChat });
  // The host mounts the thread over a commit or two.
  if (!core) return <LoadingChat />;
  return (
    <ChatRuntimeView core={core} refreshed={refreshed} serverPathRef={serverPathRef}>
      {children}
    </ChatRuntimeView>
  );
};

const LoadingChat: React.FC = () => (
  <div className="flex h-full min-h-0 items-center justify-center text-ui text-fg-faint">
    Loading chat…
  </div>
);

const ChatRuntimeView: React.FC<{
  core: ChatRuntimeCore;
  refreshed: HermesChatMessage[] | null;
  serverPathRef: React.MutableRefObject<ServerPath | null>;
  children: React.ReactNode;
}> = ({ core, refreshed, serverPathRef, children }) => {
  const { runtime, serverPath } = core;
  // This view's sends read the chat's server path through its adapter.
  serverPathRef.current = serverPath;

  useEffect(() => {
    if (!refreshed || runtime.thread.getState().isRunning) return;
    runtime.thread.reset(refreshed.map(toThreadMessage));
    serverPath.reset(toServerEntries(refreshed));
  }, [refreshed, runtime, serverPath]);

  return (
    <ServerPathContext.Provider value={serverPath}>
      <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>
    </ServerPathContext.Provider>
  );
};
