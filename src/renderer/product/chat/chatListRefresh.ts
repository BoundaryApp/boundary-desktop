import { useEffect } from 'react';

/** Hermes sends sessions.changed in bursts during a reply; list once the burst settles. */
export const SESSIONS_CHANGED_DEBOUNCE_MS = 400;

/**
 * Backstop for chat-list changes that raise no sessions.changed: chats made or renamed in
 * WebUI, which main notices only when a list finds its WebUI copy stale (it then sends
 * sessions-changed itself if anything differs), and a gateway that reconnected without
 * telling the renderer. Agents, rooms and mentions change only through Boundary or a turn,
 * which both raise sessions.changed, so the poll lists chats alone.
 */
export const CHAT_LIST_FALLBACK_POLL_MS = 60_000;

/**
 * When a view of the chat lists reads them again, shared by Chat and the agent panel: every
 * list once a burst of sessions.changed settles, the agents when main says one changed outside
 * the view (a rename), and the chats alone on the fallback poll. Each callback should be stable;
 * a new one resubscribes.
 */
export function useChatListRefresh({
  reloadLists,
  reloadAgents,
  reloadThreads,
}: {
  reloadLists: () => void;
  reloadAgents: () => void;
  reloadThreads: () => void;
}): void {
  // Main forwards Hermes's sessions.changed, and sends its own when its WebUI copy changed.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = window.electronAPI.hermesChat.onSessionsChanged(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(reloadLists, SESSIONS_CHANGED_DEBOUNCE_MS);
    });
    return () => {
      unsub();
      if (timer) clearTimeout(timer);
    };
  }, [reloadLists]);

  // Main sends this when an agent's name changed outside the chat screen.
  useEffect(() => window.electronAPI.agents.onChanged(reloadAgents), [reloadAgents]);

  useEffect(() => {
    const timer = setInterval(reloadThreads, CHAT_LIST_FALLBACK_POLL_MS);
    return () => clearInterval(timer);
  }, [reloadThreads]);
}
