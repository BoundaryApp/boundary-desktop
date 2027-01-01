import type { CodingProgressEvent } from '../../../shared/types/codingProgress';
import { createIpcStore, useIpcStore } from '../../lib/ipcStore';

const NONE: CodingProgressEvent[] = [];

/**
 * The coding tasks of every running turn, from main. A turn's tasks go when it is done. Main
 * sends nothing while a task is stuck, so a chat reopened then reads the last state from here.
 */
const tasks = createIpcStore<CodingProgressEvent[]>({
  initial: NONE,
  start: (store) => {
    const { onCodingProgress, onChatPhase } = window.electronAPI.hermesChat;
    onCodingProgress((event) =>
      store.update((held) => {
        const at = held.findIndex((t) => t.taskId === event.taskId && t.requestId === event.requestId);
        return at < 0 ? [...held, event] : held.map((t, i) => (i === at ? event : t));
      })
    );
    onChatPhase(({ phase, requestId }) => {
      if (phase !== 'done' || !store.get().some((t) => t.requestId === requestId)) return;
      store.update((held) => held.filter((t) => t.requestId !== requestId));
    });
  },
});

export function useCodingTasks(): CodingProgressEvent[] {
  return useIpcStore(tasks);
}
