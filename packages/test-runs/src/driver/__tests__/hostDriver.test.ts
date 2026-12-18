import { describe, expect, it } from 'vitest';
import { createHostDriver, type DriverPart } from '../hostDriver';
import { fail, succeed } from '../results';

type A = 'notes.add' | 'notes.clear' | 'tags.add';
type Q = 'notes.count' | 'tags.list';

function setup(over: { notesCleanup?: DriverPart<A, Q>['cleanup'] } = {}) {
  const notes: string[] = [];
  const order: string[] = [];
  const notesPart: DriverPart<A, Q> = {
    handlers: {
      'notes.add': async (_run, args) => {
        notes.push(String(args.text));
        return succeed({ id: notes.length });
      },
      'notes.clear': async () => {
        throw new Error('disk full');
      },
    },
    queries: { 'notes.count': async () => succeed({ count: notes.length }) },
    cleanup:
      over.notesCleanup ??
      (async () => {
        order.push('notes');
        return { removed: ['note'], failed: [] };
      }),
  };
  const tagsPart: DriverPart<A, Q> = {
    handlers: { 'tags.add': async () => fail('No tags here.', 'no-tags') },
    queries: { 'tags.list': async () => succeed({ tags: [] }) },
    cleanup: async () => {
      order.push('tags');
      return { removed: [], failed: [{ key: 'tag:a', error: 'locked' }] };
    },
  };
  const driver = createHostDriver<A, Q>({ parts: [notesPart, tagsPart], now: () => 1000 });
  return { driver, notes, order };
}

describe('createHostDriver', () => {
  it('routes an action to the part that owns it', async () => {
    const { driver, notes } = setup();
    expect(await driver.call('r1', 'notes.add', { text: 'hi' })).toEqual({ ok: true, data: { id: 1 } });
    expect(notes).toEqual(['hi']);
    expect(await driver.call('r1', 'tags.add', {})).toEqual({ ok: false, error: 'No tags here.', code: 'no-tags' });
  });

  it('routes a query to the part that owns it', async () => {
    const { driver } = setup();
    await driver.call('r1', 'notes.add', { text: 'a' });
    expect(await driver.query('r1', 'notes.count', {})).toEqual({ ok: true, data: { count: 1 } });
  });

  it('refuses an unknown action or query with today’s text', async () => {
    const { driver } = setup();
    expect(await driver.call('r1', 'nope' as A, {})).toEqual({ ok: false, error: 'Unknown action: nope' });
    expect(await driver.query('r1', 'nope' as Q, {})).toEqual({ ok: false, error: 'Unknown state query: nope' });
  });

  it('turns a thrown handler error into a failed result', async () => {
    const { driver } = setup();
    expect(await driver.call('r1', 'notes.clear', {})).toEqual({ ok: false, error: 'disk full' });
  });

  it('refuses calls for a run that ended', async () => {
    const { driver } = setup();
    await driver.endRun('r1');
    expect(await driver.call('r1', 'notes.add', { text: 'late' })).toEqual({ ok: false, error: 'The run ended.' });
    expect(await driver.query('r1', 'notes.count', {})).toEqual({ ok: false, error: 'The run ended.' });
  });

  it('runs every part’s cleanup in order, even when one rejects', async () => {
    const { driver, order } = setup({
      notesCleanup: async () => {
        order.push('notes');
        throw new Error('gone wrong');
      },
    });
    const ended = await driver.endRun('r1');
    expect(order).toEqual(['notes', 'tags']);
    expect(ended.removed).toEqual([]);
    expect(ended.failed).toEqual([
      { key: 'part:0', error: 'gone wrong' },
      { key: 'tag:a', error: 'locked' },
    ]);
  });

  it('observe returns only the run’s events after since', () => {
    const { driver } = setup();
    driver.emit('r1', 'note.added', { id: 1 });
    driver.emit('r2', 'note.added', { id: 9 });
    driver.emit('r1', 'note.added', { id: 2 });
    expect(driver.observe('r1', 0)).toEqual({
      events: [
        { seq: 1, at: 1000, kind: 'note.added', data: { id: 1 } },
        { seq: 2, at: 1000, kind: 'note.added', data: { id: 2 } },
      ],
      next: 2,
    });
    expect(driver.observe('r1', 1)).toEqual({ events: [{ seq: 2, at: 1000, kind: 'note.added', data: { id: 2 } }], next: 2 });
    expect(driver.observe('r3', 0)).toEqual({ events: [], next: 0 });
  });

  it('drops a run’s events when it ends', async () => {
    const { driver } = setup();
    driver.emit('r1', 'note.added', { id: 1 });
    await driver.endRun('r1');
    expect(driver.observe('r1', 0)).toEqual({ events: [], next: 0 });
  });

  it('answers the leftovers query and clear action from its parts’ leftovers and clearLeftovers', async () => {
    type LA = 'app.clear';
    type LQ = 'app.leftovers';
    let notes = 2;
    const notesPart: DriverPart<LA, LQ> = {
      handlers: {},
      queries: {},
      cleanup: async () => ({ removed: [], failed: [] }),
      leftovers: async () => ({ notes }),
      clearLeftovers: async () => {
        const removed = notes;
        notes = 0;
        return { removed, failed: [] };
      },
    };
    const tagsPart: DriverPart<LA, LQ> = {
      handlers: {},
      queries: {},
      cleanup: async () => ({ removed: [], failed: [] }),
      leftovers: async () => ({ tags: ['a', 'b'] }),
      clearLeftovers: async () => {
        throw new Error('locked');
      },
    };
    const unreadable: DriverPart<LA, LQ> = {
      handlers: {},
      queries: {},
      cleanup: async () => ({ removed: [], failed: [] }),
      leftovers: async () => {
        throw new Error('gone');
      },
    };
    const driver = createHostDriver({
      parts: [notesPart, tagsPart, unreadable],
      now: () => 0,
      leftoversQuery: 'app.leftovers',
      clearLeftoversAction: 'app.clear',
    });
    await expect(driver.query('r1', 'app.leftovers', {})).resolves.toEqual({ ok: true, data: { notes: 2, tags: ['a', 'b'] } });
    await expect(driver.call('r1', 'app.clear', {})).resolves.toEqual({ ok: true, data: { removed: 2, failed: ['part:1'] } });
    await expect(driver.query('r1', 'app.leftovers', {})).resolves.toEqual({ ok: true, data: { notes: 0, tags: ['a', 'b'] } });
  });
});
