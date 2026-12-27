import { describe, expect, it } from 'vitest';
import { createQuitSuspension, stackResource, watchStackScope } from '../runHostKit';

/** A watched host whose hooks and engine calls are recorded in order. */
function watched(o: { ready?: boolean } = {}) {
  const calls: string[] = [];
  const state = { scope: 'a', ready: o.ready ?? false, suspended: false };
  let notify!: () => void;
  const called = (name: string) => async (): Promise<void> => void calls.push(name);
  watchStackScope(
    { sweep: called('sweep'), nudge: async (name) => void calls.push(`nudge ${name}`) },
    {
      scope: () => state.scope,
      onStackChange: (listener) => {
        notify = listener;
        return () => undefined;
      },
      suspended: () => state.suspended,
      track: (_work, what) => void calls.push(`track ${what}`),
      stackReady: () => state.ready,
      onSwitchAlways: (scope) => void calls.push(`always ${scope}`),
      beforeSweep: () => void calls.push('before'),
      afterSweep: () => void calls.push('after'),
    }
  );
  return {
    state,
    /** The calls one stack change makes. */
    change(next: Partial<typeof state> = {}): string[] {
      Object.assign(state, next);
      calls.length = 0;
      notify();
      return [...calls];
    },
  };
}

describe('watchStackScope', () => {
  it('sweeps between the host’s own work on a switch, once, then nudges when the stack is ready', () => {
    const w = watched({ ready: true });
    expect(w.change({ scope: 'b' })).toEqual(['always b', 'before', 'sweep', 'track sweep', 'after', 'nudge stack', 'track nudge']);
    expect(w.change()).toEqual(['nudge stack', 'track nudge']);
  });

  it('does nothing on a change that neither switches nor readies the stack', () => {
    expect(watched().change()).toEqual([]);
  });

  it('after quit runs only the always hook', () => {
    const w = watched({ ready: true });
    expect(w.change({ suspended: true, scope: 'b' })).toEqual(['always b']);
    expect(w.change({ scope: 'a' })).toEqual([]);
  });
});

describe('createQuitSuspension', () => {
  it('sets the flag, runs the host’s own work, then logs', () => {
    const order: unknown[] = [];
    const quit = createQuitSuspension(
      (message) => order.push(message),
      () => order.push(quit.suspended())
    );
    expect(quit.suspended()).toBe(false);
    quit.suspendForQuit();
    expect(quit.suspended()).toBe(true);
    expect(order).toEqual([true, 'runs suspended for quit']);
  });
});

describe('stackResource', () => {
  it('is there only while the stack is ready', () => {
    let ready = false;
    const stack = stackResource(() => ready);
    expect(stack()).toBeNull();
    ready = true;
    expect(stack()).toBe(true);
  });
});
