import type { SignupConnectOutcome } from '../../../shared/types/hermesChat';
import { createIpcStore, useIpcStore } from '../../lib/ipcStore';
import type { SameChat } from './chatIdentity';

/** How one Connect on a sign-up card went, and the chat it belongs to. */
export interface SignupOutcomeEntry {
  /** The chat that was open when Connect was pressed; null for a new chat with no id yet. */
  chat: string | null;
  /** The session that asked, which is how a new chat is found again once it has an id. */
  askedBy: string;
  outcome: SignupConnectOutcome;
}

// Kept outside the thread: opening another chat unmounts it, and a failed Connect has to be
// shown even if that happened while it ran. Newest first.
const store = createIpcStore<SignupOutcomeEntry[]>({ initial: [] });

/** Adds an outcome, in place of an earlier one for the same chat. */
export function addSignupOutcome(added: SignupOutcomeEntry): void {
  store.update((list) => [
    added,
    ...list.filter((entry) => entry.chat !== added.chat || (added.chat === null && entry.askedBy !== added.askedBy)),
  ]);
}

/** Puts `outcome` in an entry still held; one dismissed meanwhile stays gone. */
export function updateSignupOutcome(held: SignupOutcomeEntry, outcome: SignupConnectOutcome): void {
  store.update((list) => list.map((entry) => (entry === held ? { ...entry, outcome } : entry)));
}

function belongsTo(entry: SignupOutcomeEntry, sessionId: string | null, sameChat: SameChat): boolean {
  if (sessionId === null) return entry.chat === null;
  return sameChat(entry.chat ?? entry.askedBy, sessionId);
}

export function dismissSignupOutcomes(sessionId: string | null, sameChat: SameChat): void {
  store.update((list) => list.filter((entry) => !belongsTo(entry, sessionId, sameChat)));
}

/** The latest outcome for the open chat, under any id it goes by. */
export function useSignupOutcome(sessionId: string | null, sameChat: SameChat): SignupOutcomeEntry | null {
  return useIpcStore(store).find((entry) => belongsTo(entry, sessionId, sameChat)) ?? null;
}
