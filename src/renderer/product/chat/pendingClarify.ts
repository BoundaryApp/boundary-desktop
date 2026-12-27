import type { HermesChatClarifyRequestEvent } from '../../../shared/types/hermesChat';
import { createIpcStore, useIpcStore } from '../../lib/ipcStore';

// The agent's questions waiting for answers, in every chat, for the waiting marks (quiet start
// decision 14). Main parks each one until it is answered, withdrawn or times out; this keeps the
// same list the composer's card reads (`useChatInterrupts`), for the whole renderer.

const store = createIpcStore<HermesChatClarifyRequestEvent[]>({
  initial: [],
  start: (s) => {
    window.electronAPI.hermesChat.onChatClarifyRequest((event) =>
      s.update((list) => [...list.filter((item) => item.rpcRequestId !== event.rpcRequestId), event])
    );
    window.electronAPI.hermesChat.onChatClarifyCleared(({ rpcRequestId }) =>
      s.update((list) => list.filter((item) => item.rpcRequestId !== rpcRequestId))
    );
    void refreshPendingClarify();
  },
});

/**
 * Reads main's list again. Main sends no notice when a question is answered, so the card calls
 * this after sending answers.
 */
export async function refreshPendingClarify(): Promise<void> {
  try {
    const list = await window.electronAPI.hermesChat.listPendingClarifyRequests();
    store.set(list);
  } catch {
    /* keep the last list */
  }
}

export function usePendingClarify(): HermesChatClarifyRequestEvent[] {
  return useIpcStore(store);
}

/** @internal Vitest only: questions as if main had listed them. */
export function setPendingClarifyForTests(list: HermesChatClarifyRequestEvent[]): void {
  store.setForTests(list);
}
