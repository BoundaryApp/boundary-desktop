import type { HermesChatMessage } from '../../../shared/types/hermesChat';

/**
 * `loading`: no history for the chat yet, so the loading screen shows. `refreshing`: the
 * mounted runtime stays while a newer copy of its history loads. `ready`: nothing loading.
 */
export type ChatStatus = 'loading' | 'refreshing' | 'ready';

/** A send that handed back this chat's real session id (`from` is null for a new chat). */
export interface ChatAdoption {
  from: string | null;
  to: string;
}

export interface ChatState {
  /** The open chat; null for a new chat with no session yet. */
  chatId: string | null;
  status: ChatStatus;
  /** The history the runtime mounts with. */
  history: HermesChatMessage[] | undefined;
  /** A newer copy of the open chat's history, applied to the mounted runtime in place. */
  refreshed: HermesChatMessage[] | null;
  /**
   * The id the mounted runtime was made for. An adopted id keeps it, so the runtime keeps
   * the turn it is streaming instead of remounting and dropping it.
   */
  mountKey: string;
  /** Bumped for each history load, so a newer load replaces one in flight. */
  load: number;
}

export function initialChatState(chatId: string | null): ChatState {
  return {
    chatId,
    status: chatId ? 'loading' : 'ready',
    history: undefined,
    refreshed: null,
    mountKey: chatId ?? 'none',
    load: 0,
  };
}

/**
 * The state for `nextId` once it is the open chat. Returns `prev` itself when `nextId` is
 * already open. An adoption of the open chat keeps its history and mounted runtime; any
 * other change of chat starts a load behind the loading screen.
 */
export function nextChatState(
  prev: ChatState,
  nextId: string | null,
  adoption: ChatAdoption | null
): ChatState {
  if (nextId === prev.chatId) return prev;
  if (
    adoption &&
    adoption.to === nextId &&
    adoption.from === prev.chatId &&
    prev.status !== 'loading'
  ) {
    return { ...prev, chatId: nextId, status: 'ready' };
  }
  if (!nextId) return { ...initialChatState(null), load: prev.load };
  return {
    chatId: nextId,
    status: 'loading',
    history: undefined,
    refreshed: null,
    mountKey: prev.mountKey,
    load: prev.load + 1,
  };
}

/** Load the open chat's history again: in place when it is on screen. */
export function reloadChatState(prev: ChatState): ChatState {
  if (!prev.chatId) return prev;
  return {
    ...prev,
    status: prev.status === 'loading' ? 'loading' : 'refreshing',
    load: prev.load + 1,
  };
}

/**
 * Applies a finished load. `messages` is null when the load failed: a first load then
 * shows an empty chat, and an in-place reload keeps what is on screen.
 */
export function chatLoadedState(
  prev: ChatState,
  chatId: string,
  load: number,
  messages: HermesChatMessage[] | null
): ChatState {
  if (prev.chatId !== chatId || prev.load !== load || prev.status === 'ready') return prev;
  if (prev.status === 'loading') {
    return { ...prev, status: 'ready', history: messages ?? [], mountKey: chatId };
  }
  return { ...prev, status: 'ready', refreshed: messages ?? prev.refreshed, mountKey: chatId };
}
