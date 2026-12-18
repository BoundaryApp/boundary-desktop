import { MAX_NOTE_CHARS } from '../core';
import type { Card, CardInput } from './cards';

/** 16 lowercase hex characters from the platform's random source, in Node and in browsers. */
function randomId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

interface Clock {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export type CardOwner = 'conductor' | 'tester';

/** How an ask ended: an answer, its timeout, or a cancel (a stop or quit). */
type CardEnd = 'answered' | 'timed-out' | 'cancelled';

/** Calls for one ask, beside its answer. */
export interface CardHooks {
  /** The renderer showed the card. Called at most once. */
  shown?(): void;
  /** The ask ended; `note` is the scrubbed note on a question's answer, if any. */
  settled?(how: CardEnd, note: string | undefined): void;
}

interface Pending {
  card: Card;
  owner: CardOwner;
  timer: ReturnType<typeof setTimeout>;
  hooks: CardHooks;
  shown: boolean;
  resolve(value: string | null): void;
}

/**
 * Open cards in arrival order; the renderer shows the first. Each card’s timeout
 * starts when it is asked, not when it reaches the front.
 */
/** Shows cards to the person at this machine and returns their answers. */
export interface CardHost {
  ask(card: CardInput, timeoutMs: number, owner: CardOwner, hooks?: CardHooks): Promise<string | null>;
  cancelOwned(owner: CardOwner): void;
}

export class CardQueue implements CardHost {
  private readonly pending: Pending[] = [];
  private readonly listeners = new Set<(open: boolean) => void>();
  private readonly newId: () => string;

  constructor(
    private readonly deps: {
      clock: Clock;
      publish(cards: Card[]): void;
      newId?: () => string;
      /** Removes what mustn't leave this machine from a note; the note is kept as given when absent. */
      scrubNote?: (text: string) => string;
    },
  ) {
    this.newId = deps.newId ?? randomId;
  }

  /** `owner` stays in main: the published card doesn't carry it. */
  ask(card: CardInput, timeoutMs: number, owner: CardOwner, hooks: CardHooks = {}): Promise<string | null> {
    return new Promise((resolve) => {
      const full = { ...card, id: this.newId() } as Card;
      const entry: Pending = {
        card: full,
        owner,
        resolve,
        hooks,
        shown: false,
        timer: this.deps.clock.setTimeout(() => this.settle(full.id, null, 'timed-out'), timeoutMs),
      };
      this.pending.push(entry);
      this.changed(this.pending.length === 1 ? true : undefined);
    });
  }

  /**
   * Answers an open card. `note` is kept only on a question: scrubbed, cut to MAX_NOTE_CHARS
   * characters, and dropped when blank.
   */
  answer(id: string, value: string, note?: string): boolean {
    const entry = this.pending.find((p) => p.card.id === id);
    if (!entry) return false;
    const card = entry.card;
    const valid =
      card.kind === 'question'
        ? card.answers.includes(value)
        : card.kind === 'ready'
          ? value === 'ready' || value === 'not-now'
          : value === 'allowed' || value === 'declined' || (value === 'allowed-steps' && card.kind === 'start' && card.steps !== undefined);
    if (!valid) return false;
    const kept = card.kind === 'question' && note !== undefined && note.trim() !== '' ? this.scrub(note.trim()) : undefined;
    this.settle(id, value, 'answered', kept);
    return true;
  }

  /** The renderer showed an open card. False when it isn't open. */
  shown(id: string): boolean {
    const entry = this.pending.find((p) => p.card.id === id);
    if (!entry) return false;
    if (!entry.shown) {
      entry.shown = true;
      entry.hooks.shown?.();
    }
    return true;
  }

  private scrub(note: string): string {
    const scrubbed = this.deps.scrubNote ? this.deps.scrubNote(note) : note;
    return scrubbed.slice(0, MAX_NOTE_CHARS);
  }

  open(): Card[] {
    return this.pending.map((p) => p.card);
  }

  /** Resolves every open ask with null. For quit. */
  cancelAll(): void {
    this.cancelWhere(() => true);
  }

  /** Resolves one owner's open asks with null and leaves the other owner's cards open. */
  cancelOwned(owner: CardOwner): void {
    this.cancelWhere((p) => p.owner === owner);
  }

  private cancelWhere(match: (p: Pending) => boolean): void {
    const gone = this.pending.filter(match);
    if (gone.length === 0) return;
    for (const p of gone) this.pending.splice(this.pending.indexOf(p), 1);
    for (const p of gone) {
      this.deps.clock.clearTimeout(p.timer);
      p.hooks.settled?.('cancelled', undefined);
      p.resolve(null);
    }
    this.changed(this.pending.length === 0 ? false : undefined);
  }

  onOpenChange(fn: (open: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private settle(id: string, value: string | null, how: CardEnd, note?: string): void {
    const i = this.pending.findIndex((p) => p.card.id === id);
    if (i < 0) return;
    const [entry] = this.pending.splice(i, 1);
    this.deps.clock.clearTimeout(entry.timer);
    entry.hooks.settled?.(how, note);
    entry.resolve(value);
    this.changed(this.pending.length === 0 ? false : undefined);
  }

  private changed(openState: boolean | undefined): void {
    this.deps.publish(this.open());
    if (openState === undefined) return;
    for (const fn of [...this.listeners]) fn(openState);
  }
}
