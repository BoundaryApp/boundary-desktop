import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => ({} as Record<string, (...args: any[]) => any>));
vi.mock('../ipc', () => ({
  handle: (channel: string, fn: (...args: any[]) => any) => {
    handlers[channel] = fn;
  },
}));

import { confirmQuit, isCallLive, quitDialogOn, registerCallHandlers, setCallLive, type QuitWindow } from '../callQuit';

describe('confirmQuit', () => {
  beforeEach(() => setCallLive(false));

  it('quits at once with no call', async () => {
    const show = vi.fn();
    expect(await confirmQuit(show, [])).toBe(true);
    expect(show).not.toHaveBeenCalled();
  });

  it('asks during a call and quits on Quit', async () => {
    setCallLive(true);
    const show = vi.fn().mockResolvedValue({ response: 0 });
    expect(await confirmQuit(show, [])).toBe(true);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "You're in a call",
        detail: 'Quitting leaves it.',
        buttons: ['Quit', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
      })
    );
  });

  it('asks with no call when an experiment warns, and joins warnings with a blank line', async () => {
    const show = vi.fn().mockResolvedValue({ response: 0 });
    expect(await confirmQuit(show, ['One.', 'Two.'])).toBe(true);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Quit Boundary?', detail: 'One.\n\nTwo.', buttons: ['Quit', 'Cancel'], defaultId: 0, cancelId: 1 })
    );
  });

  it('shows the call and the run warning together', async () => {
    setCallLive(true);
    const show = vi.fn().mockResolvedValue({ response: 0 });
    await confirmQuit(show, ['Run.']);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({ message: "You're in a call", detail: 'Quitting leaves it.\n\nRun.' })
    );
  });

  it('stays on Cancel', async () => {
    setCallLive(true);
    expect(await confirmQuit(vi.fn().mockResolvedValue({ response: 1 }), [])).toBe(false);
  });

  it("a second quit while asking doesn't ask twice", async () => {
    setCallLive(true);
    let answer!: (r: { response: number }) => void;
    const show = vi.fn(() => new Promise<{ response: number }>((resolve) => (answer = resolve)));
    const first = confirmQuit(show, []);
    expect(await confirmQuit(show, [])).toBe(false);
    expect(show).toHaveBeenCalledTimes(1);
    answer({ response: 0 });
    expect(await first).toBe(true);
    // The dialog is closed again, so a later quit asks anew.
    await confirmQuit(vi.fn().mockResolvedValue({ response: 1 }), []);
  });

  it('a dialog that fails counts as Cancel', async () => {
    setCallLive(true);
    expect(await confirmQuit(vi.fn().mockRejectedValue(new Error('no window')), [])).toBe(false);
    // Not stuck asking: the next quit asks again.
    const show = vi.fn().mockResolvedValue({ response: 0 });
    expect(await confirmQuit(show, [])).toBe(true);
    expect(show).toHaveBeenCalledTimes(1);
  });
});

function fakeWindow(visible: boolean, minimized = false): QuitWindow & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    restore: () => calls.push('restore'),
    show: () => {
      calls.push('show');
      visible = true;
    },
    focus: () => calls.push('focus'),
  };
}

describe('quitDialogOn', () => {
  const OPTIONS = { message: "You're in a call" };

  it('shows the window before asking when it is hidden', async () => {
    const win = fakeWindow(false);
    const sheet = vi.fn(async () => {
      win.calls.push('sheet');
      return { response: 1 };
    });
    const plain = vi.fn();
    await quitDialogOn(win, sheet, plain)(OPTIONS);
    expect(win.calls).toEqual(['show', 'focus', 'sheet']);
    expect(sheet).toHaveBeenCalledWith(win, OPTIONS);
    expect(plain).not.toHaveBeenCalled();
  });

  it('restores a minimized window before asking', async () => {
    const win = fakeWindow(true, true);
    await quitDialogOn(win, async () => ({ response: 1 }), vi.fn())(OPTIONS);
    expect(win.calls).toEqual(['restore', 'focus']);
  });

  it('asks with no parent when there is no window', async () => {
    const plain = vi.fn().mockResolvedValue({ response: 0 });
    const sheet = vi.fn();
    expect(await quitDialogOn(null, sheet, plain)(OPTIONS)).toEqual({ response: 0 });
    const destroyed = { ...fakeWindow(true), isDestroyed: () => true };
    await quitDialogOn(destroyed, sheet, plain)(OPTIONS);
    expect(plain).toHaveBeenCalledTimes(2);
    expect(sheet).not.toHaveBeenCalled();
  });
});

describe('calls:live', () => {
  const live = (sender: EventEmitter, on: boolean) => handlers['calls:live']({ sender }, on);

  beforeEach(() => {
    setCallLive(false);
    registerCallHandlers();
  });

  it('clears when the page that set it is destroyed', () => {
    const sender = new EventEmitter();
    live(sender, true);
    sender.emit('destroyed');
    expect(isCallLive()).toBe(false);
  });

  it('clears when the renderer crashes', () => {
    const sender = new EventEmitter();
    live(sender, true);
    sender.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(isCallLive()).toBe(false);
  });

  it('clears when the page reloads or navigates, but not for a frame or an in-page change', () => {
    const sender = new EventEmitter();
    live(sender, true);
    sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    expect(isCallLive()).toBe(true);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(isCallLive()).toBe(false);
  });

  it("another page going away leaves the flag, and a sender is watched once", () => {
    const first = new EventEmitter();
    const second = new EventEmitter();
    live(first, true);
    live(first, false);
    live(first, true);
    expect(first.listenerCount('destroyed')).toBe(1);
    live(second, true);
    first.emit('destroyed');
    expect(isCallLive()).toBe(true);
    second.emit('destroyed');
    expect(isCallLive()).toBe(false);
  });

  // The ring cards' watcher usually registers on the page first (calls:rings on mount).
  it('clears when another caller watched the page first', async () => {
    const { onPageGone } = await import('../services/windows');
    const sender = new EventEmitter();
    const ringClear = vi.fn();
    onPageGone(sender, ringClear);
    live(sender, true);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(isCallLive()).toBe(false);
    expect(ringClear).toHaveBeenCalledTimes(1);
  });

  it('the live flag follows calls:live', () => {
    setCallLive(false);
    registerCallHandlers();
    handlers['calls:live']({ sender: new EventEmitter() }, true);
    expect(isCallLive()).toBe(true);
    handlers['calls:live']({ sender: new EventEmitter() }, false);
    expect(isCallLive()).toBe(false);
    expect(() => handlers['calls:live']({ sender: new EventEmitter() }, 'yes')).toThrow();
    expect(isCallLive()).toBe(false);
  });
});
