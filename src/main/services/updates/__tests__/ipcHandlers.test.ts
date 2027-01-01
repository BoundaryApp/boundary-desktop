import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, value?: unknown) => unknown>(),
  calls: [] as string[],
  broadcast: vi.fn(),
  channelChanged: (): void => undefined,
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getVersion: () => '0.0.2', getPath: () => '/tmp/unused', getName: () => 'Boundary', isInApplicationsFolder: () => false },
  autoUpdater: { on: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
  net: { fetch: vi.fn() },
}));
vi.mock('electron-store', () => ({
  default: class {
    get = vi.fn();
    set = vi.fn();
  },
}));
vi.mock('electron-updater', () => ({ autoUpdater: {} }));
vi.mock('../../../ipc', () => ({
  handle: (name: string, handler: (event: unknown, value?: unknown) => unknown) => h.handlers.set(name, handler),
}));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn(), serializeError: vi.fn() }));
vi.mock('../../windows', () => ({ broadcast: h.broadcast }));
vi.mock('../../runningWork', () => ({ runningWork: vi.fn() }));
vi.mock('../legacyUpdateFiles', () => ({ removeLegacyUpdateFiles: vi.fn(async () => 0) }));
vi.mock('../UpdateService', () => ({
  UpdateService: class {
    // An app that can't update itself still reads the channel file.
    snapshot = () => ({ blocked: 'no-feed', phase: 'idle' });
    start = vi.fn();
    check = async (): Promise<void> => void h.calls.push('check');
    setChannel = async (): Promise<void> => void h.calls.push('setChannel');
    setChecksEnabled = (): void => void h.calls.push('setChecksEnabled');
  },
}));
vi.mock('../../channel/channelService', () => ({
  createChannelService: () => ({
    start: (): void => void h.calls.push('channel start'),
    refresh: async (): Promise<void> => void h.calls.push('channel refresh'),
    addons: () => [{ id: 'n8n', version: '2.50.16' }],
    onChange: (cb: () => void): void => void (h.channelChanged = cb),
  }),
}));

import { channelAddons } from '../../channel/currentChannel';
import { registerUpdateHandlers, startUpdates, updateMenuItem } from '../ipcHandlers';

beforeAll(() => registerUpdateHandlers(vi.fn(), vi.fn()));
beforeEach(() => {
  h.calls.length = 0;
});

describe('the signed channel file', () => {
  it('is read from the start of the app', async () => {
    await startUpdates();
    expect(h.calls).toEqual(['channel start']);
  });

  it('tells an open window when the add-on versions in it change', () => {
    h.channelChanged();
    expect(h.broadcast).toHaveBeenCalledWith('addons:offers-changed');
  });

  it('is where the add-on offers come from', () => {
    expect(channelAddons()).toEqual([{ id: 'n8n', version: '2.50.16' }]);
  });

  it('is refreshed by Check now and by the menu item', async () => {
    await h.handlers.get('updates:check')?.({});
    expect(h.calls.sort()).toEqual(['channel refresh', 'check']);
    h.calls.length = 0;
    updateMenuItem().click();
    expect(h.calls.sort()).toEqual(['channel refresh', 'check']);
  });

  it('is refreshed after a new channel or checks setting is stored', async () => {
    await h.handlers.get('updates:set-channel')?.({}, 'beta');
    expect(h.calls).toEqual(['setChannel', 'channel refresh']);
    h.calls.length = 0;
    await h.handlers.get('updates:set-checks-enabled')?.({}, true);
    expect(h.calls).toEqual(['setChecksEnabled', 'channel refresh']);
  });
});
