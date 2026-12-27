import type { HermesRunningTurn } from '../../../shared/types/hermesChat';
import { identitySameChat, type SameChat } from './chatIdentity';
import { createIpcStore, followMain, useIpcStore } from '../../lib/ipcStore';

// Turns running on Hermes, from main (hermesRunningTurns). One subscription for the whole
// renderer; every list, row and thread reads it, so a turn left running when its chat
// closed still shows wherever that chat appears.

const EMPTY: HermesRunningTurn[] = [];
// Turns a mounted chat screen is streaming itself. When one ends, that screen already
// shows the reply; any other turn ending means the open chat's history is stale. Kept
// after the turn ends (ids are unique) and released only when the screen detaches.
const owned = new Set<string>();

const store = createIpcStore<HermesRunningTurn[]>({
  initial: EMPTY,
  start: (self) =>
    followMain(self, {
      read: async () => orEmpty(await window.electronAPI.hermesChat.listRunningTurns()),
      onChange: (apply) => window.electronAPI.hermesChat.onRunningTurns((next) => apply(orEmpty(next))),
    }),
});

/** One shared array while nothing runs, so readers don't re-render for a new empty one. */
function orEmpty(next: HermesRunningTurn[]): HermesRunningTurn[] {
  return next.length > 0 ? next : EMPTY;
}

export function useRunningTurns(): HermesRunningTurn[] {
  return useIpcStore(store);
}

/** The running turn for a chat, matching any id it may go by. */
export function findRunningTurn(
  running: readonly HermesRunningTurn[],
  chatId: string | null | undefined,
  sameChat: SameChat = identitySameChat
): HermesRunningTurn | null {
  if (!chatId) return null;
  return running.find((t) => t.sessionIds.some((id) => sameChat(id, chatId))) ?? null;
}

export function ownRunningTurn(requestId: string): void {
  owned.add(requestId);
}

export function releaseRunningTurn(requestId: string): void {
  owned.delete(requestId);
}

export function isOwnedRunningTurn(requestId: string): boolean {
  return owned.has(requestId);
}

/** @internal Vitest only. */
export function setRunningTurnsForTests(next: HermesRunningTurn[]): void {
  store.setForTests(orEmpty(next));
}
