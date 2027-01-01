import { dispatchAppCommand } from '../useAppShortcuts';
import { createValueStore } from '../../lib/valueStore';
import type { QueuedPrompt } from './runQueue';

// Text for the next new chat's composer. One slot: a later request replaces it.
let pending: string | null = null;

/** Start a chat with text ready to edit: opens a new chat and leaves `text` in its composer. */
export function startNewChatWithDraft(text: string): void {
  pending = text;
  dispatchAppCommand('new-chat');
}

/** The stored text, once. Later calls return null until another chat is started with text. */
export function takeNewChatDraft(): string | null {
  const text = pending;
  pending = null;
  return text;
}

/**
 * What a cancelled new chat leaves behind, for whichever new composer opens next: the empty one
 * or a chat ⌘N makes. Kept apart from `pending`, and added to rather than replaced, since this is
 * text the user typed and has nowhere else.
 */
export interface KeptNewChat {
  text: string;
  voiceId?: string;
  /** Messages queued behind the cancelled one. */
  followUps: readonly QueuedPrompt[];
}

const kept = createValueStore<KeptNewChat | null>(null);
/** The chat ⌘N made last, which reads the slot as the empty composer does. */
let madeChat: string | null = null;

export function keepForNewChat(more: KeptNewChat): void {
  if (!more.text && more.followUps.length === 0) return;
  const before = kept.get();
  const voiceId = more.voiceId ?? before?.voiceId;
  kept.set({
    text: [before?.text, more.text].filter(Boolean).join('\n\n'),
    ...(voiceId ? { voiceId } : {}),
    followUps: [...(before?.followUps ?? []), ...more.followUps],
  });
}

export function newChatReadsKept(sessionId: string): void {
  madeChat = sessionId;
}

/** The slot, once, for the composer of `sessionId`; null for any other chat's. */
export function takeKeptNewChat(sessionId: string | null): KeptNewChat | null {
  if (sessionId !== null) {
    if (sessionId !== madeChat) return null;
    madeChat = null;
  }
  const found = kept.get();
  if (found) kept.set(null);
  return found;
}

export const useKeptNewChat = kept.use;

/** @internal Vitest only. */
export function resetNewChatDraftForTests(): void {
  pending = null;
  madeChat = null;
  kept.set(null);
}
