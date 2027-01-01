import { ipcMain, type WebContents } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const persistDebugLog = vi.hoisted(() => vi.fn());
vi.mock('../persistDebugLog', () => ({ persistDebugLog }));

import { fanOut, handle, handleResult, sendEvent, watchIpcPayloads } from '../ipc';

type Registered = (event: unknown, ...args: unknown[]) => unknown;

function registered(channel: string): Registered {
  const call = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!call) throw new Error(`nothing registered for ${channel}`);
  return call[1] as Registered;
}

beforeEach(() => {
  vi.mocked(ipcMain.handle).mockClear();
  persistDebugLog.mockClear();
});

describe('handle', () => {
  it('registers the handler as given, so a throw rejects the invoke', async () => {
    const handler = vi.fn(async (_event: unknown, payload: { projectId: string }) =>
      payload.projectId === 'p1' ? 2 : null
    );
    handle('hermes-projects:source-count', handler);
    const fn = registered('hermes-projects:source-count');
    await expect(fn({}, { projectId: 'p1' })).resolves.toBe(2);

    handler.mockRejectedValueOnce(new Error('sources.yaml unreadable'));
    await expect(fn({}, { projectId: 'p1' })).rejects.toThrow('sources.yaml unreadable');
  });
});

describe('handleResult', () => {
  it('passes the event and arguments through and returns the result', async () => {
    const handler = vi.fn(async () => ({ success: true }));
    handleResult('calendars:remove', handler);
    const event = { sender: { id: 3 } };
    await expect(registered('calendars:remove')(event, { slug: 'personal' })).resolves.toEqual({
      success: true,
    });
    expect(handler).toHaveBeenCalledWith(event, { slug: 'personal' });
  });

  it('keeps a failure the handler returns', async () => {
    handleResult('calendars:recheck', async () => ({ success: false, error: 'Sign-in failed.' }));
    await expect(registered('calendars:recheck')({}, { slug: 'personal' })).resolves.toEqual({
      success: false,
      error: 'Sign-in failed.',
    });
    expect(persistDebugLog).not.toHaveBeenCalled();
  });

  it('turns a thrown Error into a failure with its message', async () => {
    handleResult('hermes-projects:sources-reveal', async () => {
      throw new TypeError('Cannot read properties of undefined');
    });
    await expect(registered('hermes-projects:sources-reveal')({}, {})).resolves.toEqual({
      success: false,
      error: 'Cannot read properties of undefined',
    });
    expect(persistDebugLog).toHaveBeenCalledWith('ipc', 'handler threw', {
      channel: 'hermes-projects:sources-reveal',
      errorName: 'TypeError',
    });
  });

  it('turns a synchronous throw of a non-Error into a failure', async () => {
    handleResult('host-bridge:browser-open', () => {
      throw 'browser gone';
    });
    await expect(registered('host-bridge:browser-open')({})).resolves.toEqual({
      success: false,
      error: 'browser gone',
    });
  });

  it('never logs the arguments, which can carry a password', async () => {
    handleResult('calendars:connect', async () => {
      throw new Error('refused');
    });
    await registered('calendars:connect')({}, { password: 'abcd-efgh' });
    expect(JSON.stringify(persistDebugLog.mock.calls)).not.toContain('abcd-efgh');
  });
});

describe('sendEvent', () => {
  function contents(destroyed: boolean) {
    return { isDestroyed: () => destroyed, send: vi.fn() };
  }

  it('sends the payload, or no argument for a void event', () => {
    const live = contents(false);
    sendEvent(live as unknown as WebContents, 'hermes-kanban:open-task', 't1');
    sendEvent(live as unknown as WebContents, 'hermes-chat:sessions-changed');
    expect(live.send.mock.calls).toEqual([['hermes-kanban:open-task', 't1'], ['hermes-chat:sessions-changed']]);
  });

  it('skips a destroyed webContents, which would throw', () => {
    const gone = contents(true);
    sendEvent(gone as unknown as WebContents, 'capability:progress', 'Pulling images');
    expect(gone.send).not.toHaveBeenCalled();
  });
});

describe('watchIpcPayloads', () => {
  function contents() {
    return { isDestroyed: () => false, send: vi.fn() };
  }

  it('sees handler results and event payloads on the prefix, and nothing after the stop', async () => {
    const fn = vi.fn();
    const stop = watchIpcPayloads('addons:', fn);
    handleResult('addons:install', async () => ({ success: true }));
    handle('addons:list', (): never[] => []);
    await registered('addons:install')({}, 'twenty');
    registered('addons:list')({});
    sendEvent(contents() as unknown as WebContents, 'addons:progress', { id: 'twenty' } as never);
    sendEvent(contents() as unknown as WebContents, 'hermes-kanban:open-task', 'secret');
    handleResult('calendars:remove', async () => ({ success: true }));
    await registered('calendars:remove')({}, { slug: 'a' });
    expect(fn.mock.calls).toEqual([
      ['addons:install', '{"success":true}'],
      ['addons:list', '[]'],
      ['addons:progress', '[{"id":"twenty"}]'],
    ]);

    stop();
    sendEvent(contents() as unknown as WebContents, 'addons:progress', { id: 'x' } as never);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('sees the error result of a handler that throws', async () => {
    const fn = vi.fn();
    const stop = watchIpcPayloads('addons:', fn);
    handleResult('addons:cancel', async () => {
      throw new Error('failed with pw-1234567');
    });
    await registered('addons:cancel')({}, 'twenty');
    stop();
    expect(fn).toHaveBeenCalledWith('addons:cancel', '{"success":false,"error":"failed with pw-1234567"}');
  });

  it('returns the handler\'s own promise when nothing is watching', () => {
    const promise = Promise.resolve(1);
    handle('addons:list', (() => promise) as never);
    expect(registered('addons:list')({})).toBe(promise);
  });

  it('survives an observer that throws', async () => {
    const stop = watchIpcPayloads('addons:', () => {
      throw new Error('boom');
    });
    handleResult('addons:undo', async () => ({ success: true }));
    await expect(registered('addons:undo')({}, 'twenty')).resolves.toEqual({ success: true });
    const live = contents();
    sendEvent(live as unknown as WebContents, 'addons:progress', { id: 'x' } as never);
    expect(live.send).toHaveBeenCalled();
    stop();
  });
});

describe('fanOut', () => {
  it('sends to each page that is still there', () => {
    const page = (destroyed: boolean) => ({ isDestroyed: () => destroyed, send: vi.fn() });
    const [open, gone] = [page(false), page(true)];
    fanOut(() => [gone, open]).send('a-channel', 1);
    expect(open.send).toHaveBeenCalledWith('a-channel', 1);
    expect(gone.send).not.toHaveBeenCalled();
  });
});
