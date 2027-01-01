import { useEffect, useRef } from 'react';
import { useAui, useAuiState } from '@assistant-ui/react';
import type { ServerPath } from './serverPath';

/**
 * Takes a cancelled send's message off the screen itself. The history reload does too, but not
 * with the stack down. An edited message gives way to the version before it.
 */
export function useDropCancelledMessage(messageId: string | null, serverPath: ServerPath | null): void {
  const aui = useAui();
  // Once the run ends: its end writes what it sent into the server path.
  const running = useAuiState((s) => s.thread.isRunning);
  const dropped = useRef<string | null>(null);
  useEffect(() => {
    if (!messageId || running || dropped.current === messageId) return;
    dropped.current = messageId;
    const { messages, headId } = aui.thread.export();
    const gone = new Set([messageId]);
    for (const { message, parentId } of messages) if (parentId && gone.has(parentId)) gone.add(message.id);
    const found = messages.find((m) => m.message.id === messageId);
    if (!found) return;
    const left = messages.filter((m) => !gone.has(m.message.id));
    let head = headId ?? null;
    if (head && gone.has(head)) {
      head = left.findLast((m) => m.parentId === found.parentId)?.message.id ?? found.parentId;
      // Down to the newest reply under it.
      for (const m of left) if (m.parentId === head) head = m.message.id;
    }
    aui.thread.import({ messages: left, headId: head });
    serverPath?.drop(gone);
  }, [aui, messageId, running, serverPath]);
}
