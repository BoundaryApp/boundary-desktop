import { useEffect, useRef } from 'react';
import { createValueStore } from '../../lib/valueStore';
import { dispatchAppCommand } from '../useAppShortcuts';

/** A chat another surface asked Chat to open, numbered so the same chat can be asked for twice. */
interface ChatOpenRequest {
  chatId: string;
  seq: number;
}

const request = createValueStore<ChatOpenRequest | null>(null);
let seq = 0;

/**
 * Go to Chat and open `chatId` there, as the desktop panel's ⤢ does (ADR 0058 §10). With no
 * chat, Chat opens on whatever it shows.
 */
export function requestChatOpen(chatId: string | null): void {
  if (chatId) {
    seq += 1;
    request.set({ chatId, seq });
  }
  dispatchAppCommand('go-chat');
}

/** Chat takes each request once, including one made before it mounted. */
export function useChatOpenRequests(handler: (chatId: string) => void): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const pending = request.use();
  useEffect(() => {
    if (!pending) return;
    request.set(null);
    handlerRef.current(pending.chatId);
  }, [pending]);
}

type SendRequest =
  | { kind: 'new'; projectId: string | null; text: string; resolve: (r: { chatId: string } | { error: string }) => void }
  | { kind: 'in'; chatId: string; text: string; resolve: (r: { ok: true } | { error: string }) => void };

const sendRequest = createValueStore<SendRequest | null>(null);
/** Set from a request until Chat has answered it or its deadline has dropped it. */
let sending = false;
/** Drops the waiting request at its deadline; cleared when Chat takes it. */
let deadline: ReturnType<typeof setTimeout> | null = null;
const BUSY = 'Chat is still taking an earlier request.';
const EXPIRED = 'Chat didn’t take the request in time.';

function clearDeadline(): void {
  if (deadline !== null) clearTimeout(deadline);
  deadline = null;
}

/**
 * Queues `req` for Chat. With `withinMs`, a request Chat hasn't taken by then is dropped and
 * answered with an error, so a caller that stopped waiting can't have it run later. One Chat has
 * taken runs to its answer.
 */
function queueSend(req: SendRequest, withinMs: number | undefined): void {
  sending = true;
  sendRequest.set(req);
  if (withinMs !== undefined) {
    deadline = setTimeout(() => {
      deadline = null;
      if (sendRequest.get() !== req) return;
      sendRequest.set(null);
      sending = false;
      req.resolve({ error: EXPIRED });
    }, withinMs);
  }
  dispatchAppCommand('go-chat');
}

/**
 * Go to Chat, start a chat in `projectId` (or in no project) and send `text` from its composer,
 * as the project page's start box does. Resolves with the new chat's id once the send is queued.
 */
export function requestNewChat({
  withinMs,
  ...r
}: {
  projectId: string | null;
  text: string;
  withinMs?: number;
}): Promise<{ chatId: string } | { error: string }> {
  if (sending) return Promise.resolve({ error: BUSY });
  return new Promise((resolve) => queueSend({ kind: 'new', ...r, resolve }, withinMs));
}

/** Go to Chat, open `chatId` and send `text` from its composer. Resolves once the send is queued. */
export function requestChatSend({
  withinMs,
  ...r
}: {
  chatId: string;
  text: string;
  withinMs?: number;
}): Promise<{ ok: true } | { error: string }> {
  if (sending) return Promise.resolve({ error: BUSY });
  return new Promise((resolve) => queueSend({ kind: 'in', ...r, resolve }, withinMs));
}

/** Chat takes each send request once, including one made before it mounted. */
export function useChatSendRequests(handlers: {
  newChat(projectId: string | null, text: string): Promise<string | null>;
  sendIn(chatId: string, text: string): Promise<boolean>;
}): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const pending = sendRequest.use();
  useEffect(() => {
    if (!pending) return;
    clearDeadline();
    sendRequest.set(null);
    const done = (): void => {
      sending = false;
    };
    if (pending.kind === 'new') {
      void handlersRef.current
        .newChat(pending.projectId, pending.text)
        .then((chatId) => pending.resolve(chatId ? { chatId } : { error: 'The chat couldn’t be started.' }))
        .catch((error: unknown) => pending.resolve({ error: error instanceof Error ? error.message : String(error) }))
        .finally(done);
    } else {
      void handlersRef.current
        .sendIn(pending.chatId, pending.text)
        .then((ok) => pending.resolve(ok ? { ok: true } : { error: 'The chat couldn’t be opened.' }))
        .catch((error: unknown) => pending.resolve({ error: error instanceof Error ? error.message : String(error) }))
        .finally(done);
    }
  }, [pending]);
}

/** @internal Vitest only. */
export function resetChatOpenRequestsForTests(): void {
  request.reset();
  sendRequest.reset();
  clearDeadline();
  sending = false;
}
