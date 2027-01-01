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
import { AssistantRuntimeProvider, type AssistantRuntime } from '@assistant-ui/react';
import {
  createHermesChatModelAdapter,
  type HostedChatModelAdapter,
  type InferenceSendHandlers,
} from './hermesChatModelAdapter';
import type { HermesChatMessage } from '../../../shared/types/hermesChat';
import type { ServerPath } from './serverPath';
import { toServerEntries, toThreadMessage } from './chatHistoryMessages';
import { findRunningTurn, isOwnedRunningTurn, useRunningTurns } from './runningTurns';
import { useHostedChatRuntime, type ChatRuntimeCore } from './chatRuntimeHost';
import { unnamedQueueKey } from './runQueue';
import { ChatAdoptionContext, type IsAdoption } from './useOnChatSwitch';
import {
  chatLoadedState,
  chatMountKey,
  initialChatState,
  newComposerState,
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

const EntryKeyContext = createContext<string>('');

/** Where the open chat's queued messages are kept: under its id, or a key of its own until it has one. */
export function useRunQueueKey(sessionId: string | null): string {
  const entryKey = useContext(EntryKeyContext);
  return sessionId || unnamedQueueKey(entryKey);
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

/** The chat a send came from when another is open by the time it is answered; null had no id yet. */
export interface SentElsewhere {
  from: string | null;
}

interface HermesChatRuntimeProviderProps {
  sessionId: string | null;
  /**
   * Goes up each time the screen opens an empty composer. With an empty composer already open,
   * one that has sent gives way to a fresh one, and one that hasn't keeps its draft.
   */
  emptyOpens?: number;
  agentSlug?: string | null;
  toolsEnabled?: boolean;
  /** A send or a history load gave a chat its id. `elsewhere` is set when that chat isn't open now. */
  onSessionResolved?: (sessionId: string, storedId?: string, elsewhere?: SentElsewhere) => void;
  /** Whether two ids name the same chat (a runtime id and its stored id). */
  sameChat?: SameChat;
  children: React.ReactNode;
}

export const HermesChatRuntimeProvider: React.FC<HermesChatRuntimeProviderProps> = ({
  sessionId,
  emptyOpens = 0,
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
  const runtimeRef = useRef<AssistantRuntime | null>(null);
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
  let chat = nextChatState(state, chatId, adoptedRef.current);
  const [seenEmptyOpens, setSeenEmptyOpens] = useState(emptyOpens);
  if (emptyOpens !== seenEmptyOpens) {
    setSeenEmptyOpens(emptyOpens);
    const sent = (runtimeRef.current?.thread.getState().messages.length ?? 0) > 0;
    if (chat === state && !chatId && sent) chat = newComposerState(chat);
  }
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
  }, [chatId, chat.composer]);

  const { load, status, composer } = chat;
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

  // Names one opening of a chat with no id, since two of those look alike: a send that outlives
  // its composer must not pass for the next one's.
  const opening = useMemo(() => ({}), [sessionId, agentSlug, composer]);
  const openingRef = useRef(opening);
  openingRef.current = opening;
  const sameChatRef = useRef(sameChat);
  sameChatRef.current = sameChat;

  const resolved = useCallback((id: string, storedId?: string) => {
    const from = sessionIdRef.current;
    if (from !== id) {
      adoptedRef.current = { from, to: id };
      lastAdoptionRef.current = { from, to: id };
    }
    onSessionResolvedRef.current?.(id, storedId);
  }, []);

  const adapter = useMemo<HostedChatModelAdapter>(() => {
    const sentFrom = sessionId || null;
    const stillOpen = () => {
      const open = sessionIdRef.current;
      if (!sentFrom) return openingRef.current === opening;
      return Boolean(open) && (open === sentFrom || sameChatRef.current(open!, sentFrom));
    };
    return createHermesChatModelAdapter(() => sessionId, {
      getToolsEnabled: () => toolsEnabledRef.current,
      getAgentSlug: () => agentSlugRef.current,
      // The host keeps a turn running after its view has gone to another chat.
      onSessionResolved: (id, storedId) => {
        if (stillOpen()) resolved(id, storedId);
        else onSessionResolvedRef.current?.(id, storedId, { from: sentFrom });
      },
      onSessionMoved: (from, to) => {
        if (sessionIdRef.current === from) resolved(to);
      },
      getSendHandlers: () => sendHandlersRef.current?.() ?? null,
      getServerPath: () => serverPathRef.current,
    });
  }, [sessionId, opening, resolved]);

  const sendContext = useMemo(() => ({ register }), [register]);

  if (chat.status === 'loading') {
    return <LoadingChat />;
  }

  return (
    <InferenceSendContext.Provider value={sendContext}>
      <ChatAdoptionContext.Provider value={isAdoption}>
        <HistoryRefreshingContext.Provider value={chat.status === 'refreshing'}>
          <HermesChatRuntimeInner
            key={`${chatMountKey(chat)}:${agentSlug ?? ''}`}
            adapter={adapter}
            history={chat.history}
            refreshed={chat.refreshed}
            serverPathRef={serverPathRef}
            runtimeRef={runtimeRef}
            ids={[chat.mountId, sessionId]}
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
  adapter: HostedChatModelAdapter;
  history?: HermesChatMessage[];
  /** A newer copy of this chat's history (a background turn ended); applied in place. */
  refreshed: HermesChatMessage[] | null;
  serverPathRef: React.MutableRefObject<ServerPath | null>;
  runtimeRef: React.MutableRefObject<AssistantRuntime | null>;
  ids: (string | null)[];
  agentSlug: string | null;
  sameChat: SameChat;
  children: React.ReactNode;
}> = ({ adapter, history, refreshed, serverPathRef, runtimeRef, ids, agentSlug, sameChat, children }) => {
  const core = useHostedChatRuntime({ ids, agentSlug, history, adapter, sameChat });
  // The host mounts the thread over a commit or two.
  if (!core) return <LoadingChat />;
  return (
    <ChatRuntimeView core={core} refreshed={refreshed} serverPathRef={serverPathRef} runtimeRef={runtimeRef}>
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
  runtimeRef: React.MutableRefObject<AssistantRuntime | null>;
  children: React.ReactNode;
}> = ({ core, refreshed, serverPathRef, runtimeRef, children }) => {
  const { runtime, serverPath, entryKey } = core;
  // This view's sends read the chat's server path through its adapter.
  serverPathRef.current = serverPath;
  runtimeRef.current = runtime;

  useEffect(() => {
    if (!refreshed || runtime.thread.getState().isRunning) return;
    runtime.thread.reset(refreshed.map(toThreadMessage));
    serverPath.reset(toServerEntries(refreshed));
  }, [refreshed, runtime, serverPath]);

  return (
    <ServerPathContext.Provider value={serverPath}>
      <EntryKeyContext.Provider value={entryKey}>
        <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>
      </EntryKeyContext.Provider>
    </ServerPathContext.Provider>
  );
};
