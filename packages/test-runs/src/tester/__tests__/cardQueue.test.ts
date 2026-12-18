import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card, CardInput } from '../cards';
import { CardQueue } from '../cardQueue';

const start: CardInput = { kind: 'start', developer: 'd', title: 't', channelName: 'c', asks: 1, minutes: 2, supervised: 0, lines: [] };
const approval: CardInput = { kind: 'approval', developer: 'd', text: 'x' };
const ready: CardInput = { kind: 'ready', developer: 'd', step: 's', where: 'w', watch: 'x' };
const question: CardInput = { kind: 'question', developer: 'd', step: 's', ask: 'q', answers: ['a', 'b'] };

describe('CardQueue', () => {
  let published: Card[][];
  let n: number;
  let q: CardQueue;
  beforeEach(() => {
    vi.useFakeTimers();
    published = [];
    n = 0;
    q = new CardQueue({
      clock: { setTimeout, clearTimeout },
      publish: (c) => published.push(c),
      newId: () => `id${++n}`,
    });
  });
  afterEach(() => vi.useRealTimers());

  it('publishes the full list in arrival order and answers resolve', async () => {
    const a = q.ask(start, 1000, 'tester');
    const b = q.ask(approval, 1000, 'tester');
    expect(q.open().map((c) => c.id)).toEqual(['id1', 'id2']);
    expect(published.at(-1)?.map((c) => c.id)).toEqual(['id1', 'id2']);
    expect(q.answer('id1', 'allowed')).toBe(true);
    await expect(a).resolves.toBe('allowed');
    expect(published.at(-1)?.map((c) => c.id)).toEqual(['id2']);
    expect(q.answer('id2', 'declined')).toBe(true);
    await expect(b).resolves.toBe('declined');
    expect(published.at(-1)).toEqual([]);
  });

  it('times out with null and removes the card, counting from ask', async () => {
    const a = q.ask(start, 1000, 'tester');
    vi.advanceTimersByTime(500);
    const b = q.ask(approval, 1000, 'tester');
    vi.advanceTimersByTime(500);
    await expect(a).resolves.toBeNull();
    expect(q.open().map((c) => c.id)).toEqual(['id2']);
    vi.advanceTimersByTime(500);
    await expect(b).resolves.toBeNull();
    expect(q.open()).toEqual([]);
  });

  it('returns false for unknown ids and invalid values, leaving the card open', () => {
    void q.ask(start, 1000, 'tester');
    void q.ask(question, 1000, 'tester');
    expect(q.answer('nope', 'allowed')).toBe(false);
    expect(q.answer('id1', 'maybe')).toBe(false);
    expect(q.answer('id2', 'allowed')).toBe(false);
    expect(q.open()).toHaveLength(2);
    expect(q.answer('id2', 'b')).toBe(true);
  });

  it('a ready card takes ready or not-now and nothing else', async () => {
    const r = q.ask(ready, 1000, 'tester');
    expect(q.answer('id1', 'allowed')).toBe(false);
    expect(q.answer('id1', 'declined')).toBe(false);
    expect(q.answer('id1', 'x')).toBe(false);
    expect(q.open()).toHaveLength(1);
    expect(q.answer('id1', 'ready')).toBe(true);
    await expect(r).resolves.toBe('ready');
    const n = q.ask(ready, 1000, 'tester');
    expect(q.answer('id2', 'not-now')).toBe(true);
    await expect(n).resolves.toBe('not-now');
  });

  it('cancelAll resolves every ask with null', async () => {
    const a = q.ask(start, 1000, 'tester');
    const b = q.ask(question, 1000, 'tester');
    q.cancelAll();
    await expect(a).resolves.toBeNull();
    await expect(b).resolves.toBeNull();
    expect(q.open()).toEqual([]);
    expect(published.at(-1)).toEqual([]);
  });

  it('onOpenChange fires on first open and last close', () => {
    const seen: boolean[] = [];
    const off = q.onOpenChange((o) => seen.push(o));
    void q.ask(start, 1000, 'tester');
    void q.ask(approval, 1000, 'tester');
    expect(seen).toEqual([true]);
    q.answer('id1', 'allowed');
    expect(seen).toEqual([true]);
    q.answer('id2', 'allowed');
    expect(seen).toEqual([true, false]);
    off();
    void q.ask(start, 1000, 'tester');
    expect(seen).toEqual([true, false]);
  });

  it('onOpenChange fires false on timeout and cancelAll', () => {
    const seen: boolean[] = [];
    q.onOpenChange((o) => seen.push(o));
    void q.ask(start, 1000, 'tester');
    vi.advanceTimersByTime(1000);
    void q.ask(start, 1000, 'tester');
    q.cancelAll();
    expect(seen).toEqual([true, false, true, false]);
  });

  it('cancelOwned resolves only that owner’s asks and keeps the others open', async () => {
    const mine = q.ask(question, 1000, 'conductor');
    const theirs = q.ask(approval, 1000, 'tester');
    q.cancelOwned('conductor');
    await expect(mine).resolves.toBeNull();
    expect(q.open().map((c) => c.id)).toEqual(['id2']);
    expect(published.at(-1)?.map((c) => c.id)).toEqual(['id2']);
    expect(q.answer('id2', 'allowed')).toBe(true);
    await expect(theirs).resolves.toBe('allowed');
  });

  it('cancelOwned clears the cancelled cards’ timers and publishes nothing when the owner has none', () => {
    void q.ask(question, 1000, 'tester');
    void q.ask(question, 1000, 'conductor');
    const count = published.length;
    q.cancelOwned('conductor');
    expect(vi.getTimerCount()).toBe(1);
    q.cancelOwned('conductor');
    expect(published.length).toBe(count + 1);
  });

  it('onOpenChange stays true while another owner’s card is open, and fires false when the last goes', () => {
    const seen: boolean[] = [];
    q.onOpenChange((o) => seen.push(o));
    void q.ask(question, 1000, 'tester');
    void q.ask(question, 1000, 'conductor');
    q.cancelOwned('conductor');
    expect(seen).toEqual([true]);
    q.cancelOwned('tester');
    expect(seen).toEqual([true, false]);
  });

  it('keeps the owner off the published card', () => {
    void q.ask(question, 1000, 'conductor');
    expect(Object.keys(q.open()[0])).not.toContain('owner');
    expect(Object.keys(published.at(-1)![0])).not.toContain('owner');
  });

  it('a question answer may carry a note, scrubbed and cut to 500 characters, given to the settled hook', async () => {
    const scrubbed = new CardQueue({
      clock: { setTimeout, clearTimeout },
      publish: () => {},
      newId: () => 'n1',
      scrubNote: (text) => text.split('/Users/sam').join('~'),
    });
    const settled = vi.fn();
    const a = scrubbed.ask(question, 1000, 'tester', { settled });
    expect(scrubbed.answer('n1', 'a', `see /Users/sam/x ${'y'.repeat(600)}`)).toBe(true);
    await expect(a).resolves.toBe('a');
    const note = settled.mock.calls[0][1] as string;
    expect(settled.mock.calls[0][0]).toBe('answered');
    expect(note.startsWith('see ~/x ')).toBe(true);
    expect(note).toHaveLength(500);
  });

  it('drops an empty note and a note on a card that isn’t a question', async () => {
    const settled = vi.fn();
    const a = q.ask(question, 1000, 'tester', { settled });
    q.answer('id1', 'a', '   ');
    await a;
    expect(settled).toHaveBeenCalledWith('answered', undefined);
    const b = q.ask(approval, 1000, 'tester', { settled });
    q.answer('id2', 'allowed', 'a note');
    await b;
    expect(settled).toHaveBeenLastCalledWith('answered', undefined);
  });

  it('shown calls the card’s shown hook once, and is false for a card that isn’t open', () => {
    const shown = vi.fn();
    void q.ask(question, 1000, 'tester', { shown });
    expect(q.shown('id1')).toBe(true);
    expect(q.shown('id1')).toBe(true);
    expect(shown).toHaveBeenCalledTimes(1);
    expect(q.shown('nope')).toBe(false);
  });

  it('the settled hook says timed-out on a timeout and cancelled on a cancel', async () => {
    const settled = vi.fn();
    void q.ask(question, 1000, 'tester', { settled });
    vi.advanceTimersByTime(1000);
    expect(settled).toHaveBeenLastCalledWith('timed-out', undefined);
    void q.ask(question, 1000, 'tester', { settled });
    q.cancelOwned('tester');
    expect(settled).toHaveBeenLastCalledWith('cancelled', undefined);
  });

  it('generates hex ids by default', () => {
    const d = new CardQueue({ clock: { setTimeout, clearTimeout }, publish: () => {} });
    void d.ask(start, 1000, 'tester');
    expect(d.open()[0].id).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('CardQueue default ids', () => {
  it('gives each card 16 lowercase hex characters without Node’s crypto module', () => {
    let published: Card[] = [];
    const queue = new CardQueue({ clock: { setTimeout, clearTimeout }, publish: (cards) => (published = cards) });
    void queue.ask({ kind: 'approval', developer: 'Dev', text: 'Do it' }, 1_000, 'tester');
    void queue.ask({ kind: 'approval', developer: 'Dev', text: 'Again' }, 1_000, 'tester');
    expect(published.map((c) => c.id)).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/), expect.stringMatching(/^[0-9a-f]{16}$/)]);
    expect(published[0].id).not.toBe(published[1].id);
    queue.cancelAll();
  });
});
