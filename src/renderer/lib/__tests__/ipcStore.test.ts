import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createIpcStore, followMain, resetIpcStoresForTests, useIpcStore } from '../ipcStore';

describe('createIpcStore', () => {
  it('starts once, on the first subscribe', () => {
    const start = vi.fn();
    const store = createIpcStore({ initial: 0, start });
    expect(start).not.toHaveBeenCalled();
    const off1 = store.subscribe(() => undefined);
    const off2 = store.subscribe(() => undefined);
    expect(start).toHaveBeenCalledTimes(1);
    off1();
    off2();
    store.subscribe(() => undefined);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('notifies subscribers on set and update, and stops after unsubscribe', () => {
    const store = createIpcStore({ initial: 1 });
    const listener = vi.fn();
    const off = store.subscribe(listener);
    store.set(2);
    store.update((n) => n * 10);
    expect(store.get()).toBe(20);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    store.set(3);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('feeds components through useIpcStore', () => {
    const store = createIpcStore({
      initial: 'idle',
      start: (s) => s.set('loaded'),
    });
    const { result } = renderHook(() => useIpcStore(store));
    expect(result.current).toBe('loaded');
    act(() => store.set('pushed'));
    expect(result.current).toBe('pushed');
  });

  it('a test value does not start the store, so a later subscribe keeps it', () => {
    const start = vi.fn((s: { set: (n: number) => void }) => s.set(0));
    const store = createIpcStore({ initial: -1, start });
    store.setForTests(5);
    store.subscribe(() => undefined);
    expect(start).not.toHaveBeenCalled();
    expect(store.get()).toBe(5);
  });

  it('reset puts every store back to initial and lets it start again', () => {
    const start = vi.fn();
    const store = createIpcStore({ initial: 'a', start });
    store.subscribe(() => undefined);
    store.set('b');
    resetIpcStoresForTests();
    expect(store.get()).toBe('a');
    store.subscribe(() => undefined);
    expect(start).toHaveBeenCalledTimes(2);
  });
});

describe('followMain', () => {
  function follow(accept?: (first: string | null) => boolean) {
    const calls: string[] = [];
    let send!: (next: string | null) => void;
    let answer!: (first: string | null) => void;
    let fail!: (error: Error) => void;
    const store = createIpcStore<string | null>({
      initial: 'initial',
      start: (self) =>
        followMain(self, {
          onChange: (apply) => {
            calls.push('subscribe');
            send = apply;
          },
          read: () => {
            calls.push('read');
            return new Promise((resolve, reject) => {
              answer = resolve;
              fail = reject;
            });
          },
          accept,
        }),
    });
    store.start();
    return {
      store,
      calls,
      send: (next: string | null) => send(next),
      answer: async (first: string | null) => {
        answer(first);
        await Promise.resolve();
      },
      fail: async () => {
        fail(new Error('IPC closed'));
        await Promise.resolve();
      },
    };
  }

  it('subscribes before it reads, then takes the read and later events', async () => {
    const main = follow();
    expect(main.calls).toEqual(['subscribe', 'read']);
    await main.answer('read');
    expect(main.store.get()).toBe('read');
    main.send('event');
    expect(main.store.get()).toBe('event');
  });

  it('keeps an event that arrives during the read, even one equal to the initial value', async () => {
    const main = follow();
    main.send('initial');
    await main.answer('read');
    expect(main.store.get()).toBe('initial');
  });

  it('keeps the value and still follows events when the read fails', async () => {
    const main = follow();
    await main.fail();
    expect(main.store.get()).toBe('initial');
    main.send('event');
    expect(main.store.get()).toBe('event');
  });

  it('treats a read that throws at once as failed', () => {
    const store = createIpcStore({ initial: 'initial' });
    const read = (): Promise<string> => {
      throw new Error('no bridge');
    };
    expect(() => followMain(store, { read, onChange: () => undefined })).not.toThrow();
    expect(store.get()).toBe('initial');
  });

  it('drops a first read that accept refuses, and takes events without asking it', async () => {
    const accept = vi.fn((first: string | null) => first !== null);
    const main = follow(accept);
    await main.answer(null);
    expect(accept).toHaveBeenCalledWith(null);
    expect(main.store.get()).toBe('initial');
    main.send(null);
    expect(main.store.get()).toBeNull();
    expect(accept).toHaveBeenCalledTimes(1);
  });
});
