// **Run now** and **Cancel** on a held send (workload plan Phase 1), from the open chat or its
// rail row. A cancelled message waits here until a composer of its chat takes it, so it survives
// a chat that isn't open: the chat's runtime, and its draft, may be gone or not made yet.

import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { Button } from '@boundaryapp/ui/button';
import type { SameChat } from './chatIdentity';
import { createValueStore } from '../../lib/valueStore';
import { isOwnedRunningTurn, ownRunningTurn, releaseRunningTurn } from './runningTurns';
import {
  enqueuePrompt,
  getRunQueue,
  pauseRunQueue,
  resumeRunQueue,
  takeQueuedPrompt,
  type QueuedPrompt,
} from './runQueue';
import { readChatDraft, writeChatDraft } from './chatDrafts';
import { keepForNewChat, takeKeptNewChat, useKeptNewChat } from './newChatDraft';
import { CANCELLED_TO_NEXT_CHAT, CANCEL_FAILED, CANCEL_TOO_LATE } from './chatLabels';

interface ReturnedSend {
  /** The chat whose composer gets it. */
  chatIds: readonly string[];
  text: string;
  voiceId?: string;
  /** The message on screen to take off, if the send had added one. */
  messageId?: string;
}

const returned = createValueStore<readonly ReturnedSend[]>([]);
const notice = createValueStore<string | null>(null);
/** Takes a cancelled new chat off the screen; true when its text is on screen now. */
type DropNewChat = (chatIds: readonly string[]) => boolean;
let dropNewChat: DropNewChat | null = null;

/** Open composers, asked at the press which message is the held one. */
const openViews = new Set<(chatIds: readonly string[]) => string | null>();

export function runHeldNow(requestId: string): void {
  void window.electronAPI.hermesChat.runHeldTurnNow({ requestId });
}

/** Cancels on their way, so a second press doesn't find the message gone and call it too late. */
const cancelling = new Set<string>();

export async function cancelHeldTurn(requestId: string, chatIds: readonly string[]): Promise<void> {
  if (cancelling.has(requestId)) return;
  cancelling.add(requestId);
  try {
    await cancel(requestId, chatIds);
  } finally {
    cancelling.delete(requestId);
  }
}

async function cancel(requestId: string, chatIds: readonly string[]): Promise<void> {
  notice.set(null);
  // A turn this screen streams isn't reloaded when it ends. Given up before main answers, because
  // main unlists the turn in its own time, and the reload is what takes the message off the screen.
  // Asked now: once main answers, a reload may already have changed which message is last.
  const messageId = [...openViews].map((ask) => ask(chatIds)).find(Boolean) ?? undefined;
  const owned = isOwnedRunningTurn(requestId);
  releaseRunningTurn(requestId);
  // Follow-ups queued behind the message were written to come after it.
  const pausing = chatIds.filter((id) => !getRunQueue(id).paused);
  for (const id of pausing) pauseRunQueue(id);
  const nothingChanged = (why: string) => {
    if (owned) ownRunningTurn(requestId);
    for (const id of pausing) resumeRunQueue(id);
    notice.set(why);
  };
  let result;
  try {
    result = await window.electronAPI.hermesChat.cancelHeldSend({ requestId });
  } catch {
    return nothingChanged(CANCEL_FAILED);
  }
  if (!result) return nothingChanged(CANCEL_TOO_LATE);
  const { text, writingVoiceId, newChat, resent } = result;
  const voice = writingVoiceId ? { voiceId: writingVoiceId } : {};
  if (newChat) return keepCancelledChat(chatIds, text, voice);
  returned.set([
    ...returned.get(),
    { chatIds, text, ...voice, ...(messageId && !resent ? { messageId } : {}) },
  ]);
}

/** The chat goes with its only message, so what was in its composer goes to the next new chat. */
function keepCancelledChat(chatIds: readonly string[], text: string, voice: { voiceId?: string }): void {
  const draft = readChatDraft(chatIds);
  writeChatDraft(chatIds, '');
  const followUps = chatIds.flatMap((id) => getRunQueue(id).items.map((item) => takeQueuedPrompt(id, item.id)!));
  keepForNewChat({ text: [draft, text].filter(Boolean).join('\n\n'), ...voice, followUps });
  if (!dropNewChat?.(chatIds)) notice.set(CANCELLED_TO_NEXT_CHAT);
}

/** The screen with a chat list: takes a cancelled new chat off it. */
export function useNewChatCancelled(handler: DropNewChat): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const call: DropNewChat = (chatIds) => ref.current(chatIds);
    dropNewChat = call;
    return () => {
      if (dropNewChat === call) dropNewChat = null;
    };
  }, []);
}

/** What a composer does with what Cancel gives back. */
export interface ReturnedComposer {
  /** Adds to the composer, below any draft. */
  take(text: string, voiceId?: string, messageId?: string): void;
  /** The last message the user sent here, to name the one Cancel takes back. */
  lastSentId(): string | null;
  /** What the composer holds, emptying it. */
  empty(): { text: string; voiceId?: string };
}

const requeue = (key: string, items: readonly QueuedPrompt[]): void => {
  for (const item of items) enqueuePrompt(key, item.text, item.voiceId);
  // They were written to follow a message that didn't go.
  if (items.length > 0) pauseRunQueue(key);
};

/**
 * The open chat's composer takes what was cancelled in it. The new-chat composer takes what
 * cancelled new chats left, and gives it back if it closes unsent.
 */
export function useReturnedSends(
  sessionId: string | null,
  queueKey: string,
  sameChat: SameChat,
  composer: ReturnedComposer
): void {
  const waiting = returned.use();
  const keptNewChat = useKeptNewChat();
  const ref = useRef(composer);
  ref.current = composer;
  const queueKeyRef = useRef(queueKey);
  queueKeyRef.current = queueKey;
  /** Set while the composer with no chat holds text from the slot. */
  const holding = useRef(false);

  useEffect(() => {
    if (sessionId === null) return;
    holding.current = false;
    const ask = (chatIds: readonly string[]) =>
      chatIds.some((id) => sameChat(id, sessionId)) ? ref.current.lastSentId() : null;
    openViews.add(ask);
    return () => void openViews.delete(ask);
  }, [sessionId, sameChat]);

  useEffect(() => {
    const mine = (send: ReturnedSend) => sessionId !== null && send.chatIds.some((id) => sameChat(id, sessionId));
    // Read from the store, not the render: another view of the chat may have taken it since.
    const taken = returned.get().filter(mine);
    if (taken.length > 0) returned.set(returned.get().filter((send) => !mine(send)));
    for (const send of taken) ref.current.take(send.text, send.voiceId, send.messageId);
    const fromSlot = takeKeptNewChat(sessionId);
    if (!fromSlot) return;
    holding.current = sessionId === null;
    ref.current.take(fromSlot.text, fromSlot.voiceId);
    requeue(queueKeyRef.current, fromSlot.followUps);
  }, [waiting, keptNewChat, sessionId, sameChat]);

  // A chat with no id keeps no draft, so its composer hands the text back as it goes.
  useEffect(
    () => () => {
      if (!holding.current) return;
      holding.current = false;
      const key = queueKeyRef.current;
      const followUps = getRunQueue(key).items.map((item) => takeQueuedPrompt(key, item.id)!);
      keepForNewChat({ ...ref.current.empty(), followUps });
    },
    []
  );
}

/** Says that a **Cancel** did nothing, over whichever screen it was pressed on. */
export const HeldNotice: React.FC = () => {
  const text = notice.use();
  if (!text) return null;
  return (
    <div className="wb-toast is-screen" role="status">
      {text}
      <Button type="button" variant="quiet" size="icon-xs" aria-label="Dismiss" onClick={() => notice.set(null)}>
        <X className="size-3" aria-hidden="true" />
      </Button>
    </div>
  );
};

/** @internal Vitest only. */
export function resetHeldActionsForTests(): void {
  returned.set([]);
  notice.set(null);
  dropNewChat = null;
  openViews.clear();
}
