import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredCalendarAccount } from '../../assistant/calendar/calendarStore';
import { stubPlatform } from '../../__tests__/stubPlatform';

/** A fake utilityProcess child that answers `start` with `ready` and exits on `stop`. */
class FakeChild extends EventEmitter {
  postMessage = vi.fn((message: { type: string }) => {
    if (message.type === 'start') setImmediate(() => this.emit('message', { type: 'ready', mcpPort: nextMcpPort, browserPort: nextBrowserPort }));
    if (message.type === 'stop') setImmediate(() => this.emit('exit', 0));
  });
  kill = vi.fn(() => this.emit('exit', 0));
}

let lastChild: FakeChild | null = null;
/** The browser port the next fake bridge reports. */
let nextBrowserPort = 2;
/** The MCP port the next fake bridge reports. */
let nextMcpPort = 1;
const fork = vi.fn(() => (lastChild = new FakeChild()));
const sent: Array<[string, unknown]> = [];

// This file's own app folders, so the audit log and browser profile stay out of the run's TMPDIR.
const appDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtempSync(join(tmpdir(), 'host-bridge-service-'));
});
afterAll(() => fs.rmSync(appDir, { recursive: true, force: true }));

vi.mock('electron', () => {
  return {
    app: { getPath: () => appDir },
    // Keychain unavailable: tokens live for the test only.
    safeStorage: { isAsyncEncryptionAvailable: async () => false },
    utilityProcess: { fork },
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel: string, payload: unknown) => sent.push([channel, payload]) } }],
    },
    Notification: class {
      static isSupported() {
        return false;
      }
    },
    clipboard: {},
    dialog: {},
    shell: {},
  };
});

let storedClients = 0;
let agentStopped = false;
vi.mock('../hostBridgeStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hostBridgeStore')>()),
  getExpectedHermesClients: () => storedClients,
  setExpectedHermesClients: (count: number) => {
    storedClients = count;
  },
  isHostBridgeAgentStopped: () => agentStopped,
  setHostBridgeAgentStopped: (stopped: boolean) => {
    agentStopped = stopped;
  },
}));

const debugLog = vi.hoisted(() => vi.fn());
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: debugLog }));

let calendarAccounts: StoredCalendarAccount[] = [];
let calendarStoreFails = false;
vi.mock('../../assistant/calendar/calendarStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../assistant/calendar/calendarStore')>()),
  listCalendarAccounts: () => {
    if (calendarStoreFails) throw new Error('store unreadable');
    return calendarAccounts;
  },
  getMacCalendarAccount: () => {
    if (calendarStoreFails) throw new Error('store unreadable');
    return calendarAccounts.find((account) => account.provider === 'mac') ?? null;
  },
  hasCalendarAccounts: () => calendarAccounts.length > 0,
}));

/** Stands in for the calendar helper: one synthetic calendar. */
const helperRequest = vi.fn(async (op: string) =>
  op === 'listCalendars' ? [{ id: 'cal-1', title: 'Work', color: '#336699', source: 'iCloud', kind: 'icloud', writable: true }] : []
);
vi.mock('../../assistant/calendar/macCalendarHelper', () => ({
  getMacCalendarHelper: () => ({ request: helperRequest }),
}));

/** Where the credential client files go: the Bitwarden add-on's secrets folder, or null with no stack. */
let credentialFolder: string | null = null;
vi.mock('../../assistant/resolveAssistantRoot', () => ({
  tryResolveAssistantRoot: () => ({ root: credentialFolder === null ? null : '/stack' }),
}));
vi.mock('../../addons/bitwardenFolders', () => ({ bitwardenSecretsDir: async () => credentialFolder }));

/** The bridge service with the modules it was split into, wired as registration wires them in the app. */
async function loadService() {
  const service = await import('../hostBridgeService');
  const readiness = await import('../bridgeReadiness');
  const credentials = await import('../credentialClientFiles');
  (await import('../../assistant/calendar/calendarBridgeRoute')).registerCalendarBridgeRoute();
  return { ...service, ...readiness, ...credentials };
}

const provisionHermes = vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true }));

/** The tokens a fake child was started with. */
const startTokens = (child: FakeChild | null) => {
  const start = child?.postMessage.mock.calls.map(([message]) => message).find((message) => message.type === 'start');
  const { mcpToken, browserToken } = start as unknown as { mcpToken: string; browserToken: string };
  return { mcpToken, browserToken };
};

const waitFor = async (pred: () => boolean) => {
  for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setImmediate(r));
  if (!pred()) throw new Error(`Still waiting after 100 turns of the event loop for ${pred.toString()}`);
};

// The first import transforms the service's whole module graph, which on a busy machine takes longer
// than a test may. Later imports reuse the transforms and only evaluate the modules again.
beforeAll(async () => {
  await loadService();
}, 60_000);

beforeEach(() => {
  vi.resetModules();
  fork.mockClear();
  provisionHermes.mockClear();
  provisionHermes.mockResolvedValue({ success: true });
  sent.length = 0;
  storedClients = 0;
  agentStopped = false;
  calendarAccounts = [];
  calendarStoreFails = false;
  debugLog.mockClear();
  helperRequest.mockClear();
  nextBrowserPort = 2;
  nextMcpPort = 1;
  credentialFolder = null;
});

describe('host bridge lifecycle', () => {
  it('starts once and shares the startup', async () => {
    const service = await loadService();
    const [a, b] = await Promise.all([service.ensureHostBridgeStarted(), service.ensureHostBridgeStarted()]);
    expect(a).toBe(b);
    expect(fork).toHaveBeenCalledTimes(1);
    await service.stopHostBridge();
  });

  it('never starts again once Boundary is quitting', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    await service.stopHostBridge();
    await expect(service.ensureHostBridgeStarted()).rejects.toThrow(/quitting/);
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it('pauses, and resumes with the same tokens and ports', async () => {
    const service = await loadService();
    const before = await service.ensureHostBridgeStarted();
    const tokens = startTokens(lastChild);
    await service.pauseHostBridge();
    // Nothing else in the app may bring it back meanwhile.
    await expect(service.ensureHostBridgeStarted()).rejects.toThrow(/paused/);
    expect(fork).toHaveBeenCalledTimes(1);
    expect(await service.resumeHostBridge()).toEqual(before);
    expect(startTokens(lastChild)).toEqual(tokens);
    expect(lastChild?.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'start', mcpPort: 1, browserPort: 2 }));
    expect(agentStopped).toBe(false);
    expect(provisionHermes).not.toHaveBeenCalled();
    await service.stopHostBridge();
  });

  it('stays down when Boundary quits during a pause', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    await service.pauseHostBridge();
    await service.stopHostBridge();
    await expect(service.resumeHostBridge()).rejects.toThrow(/quitting/);
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it('keeps restarting a bridge that crashes after healthy runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const service = await loadService();
      await service.ensureHostBridgeStarted();
      for (let crash = 1; crash <= 4; crash++) {
        await vi.advanceTimersByTimeAsync(61_000);
        lastChild?.emit('exit', 1);
        // A restart after a healthy run waits the first back-off, 1 s.
        await vi.advanceTimersByTimeAsync(1_000);
        await waitFor(() => fork.mock.calls.length === crash + 1);
        expect(fork).toHaveBeenCalledTimes(crash + 1);
        await waitFor(() => service.getHostToolsState() === 'waiting');
      }
      await service.stopHostBridge();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails a pending request at once when the bridge exits', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    const state = service.getBoundaryBrowserState();
    lastChild?.emit('exit', 1);
    // Settled before the event loop turns once: no request timeout was involved.
    const turn = new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending')));
    const answer = await Promise.race([state, turn]);
    expect(answer).not.toBe('pending');
    expect(answer).toMatchObject({ running: false });
    await service.stopHostBridge();
  });

  it('answers a status poll without starting the bridge', async () => {
    const service = await loadService();
    const state = await service.getBoundaryBrowserState();
    expect(state.running).toBe(false);
    expect(fork).not.toHaveBeenCalled();
  });

  it('says connected once as many Hermes clients as last time have listed the tools', async () => {
    storedClients = 2;
    const service = await loadService();
    expect(service.getHostToolsState()).toBe('off');
    await service.ensureHostBridgeStarted();
    expect(service.getHostToolsState()).toBe('waiting');
    lastChild?.emit('message', { type: 'hermes-clients', count: 1 });
    expect(service.getHostToolsState()).toBe('waiting');
    lastChild?.emit('message', { type: 'hermes-clients', count: 2 });
    expect(service.getHostToolsState()).toBe('connected');
    await service.stopHostBridge();
    expect(service.getHostToolsState()).toBe('off');
    expect(sent.filter(([channel]) => channel === 'host-bridge:tools-state').map(([, state]) => state)).toEqual([
      'waiting',
      'connected',
      'off',
    ]);
  });

  it('settles once Hermes has had its 15 s parked retry, and remembers the count for next time', async () => {
    storedClients = 4;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const service = await loadService();
      // The fake child answers on setImmediate, which stays real.
      await service.ensureHostBridgeStarted();
      // Hermes may still be starting: no settle until a first client shows up.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(service.getHostToolsState()).toBe('waiting');
      lastChild?.emit('message', { type: 'hermes-clients', count: 3 });
      expect(service.getHostToolsState()).toBe('waiting');
      await vi.advanceTimersByTimeAsync(44_000);
      expect(service.getHostToolsState()).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(service.getHostToolsState()).toBe('connected');
      expect(storedClients).toBe(3);
      await service.stopHostBridge();
    } finally {
      vi.useRealTimers();
    }
  });

  it('remembers the live client count, not every session a re-initializing client opened', async () => {
    storedClients = 1;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const service = await loadService();
      await service.ensureHostBridgeStarted();
      expect(lastChild?.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'start', sessionIdleMs: 35_000 }));
      lastChild?.emit('message', { type: 'hermes-clients', count: 1 });
      expect(service.getHostToolsState()).toBe('connected');
      // Hermes re-initializes: the new session overlaps the old one until it expires.
      lastChild?.emit('message', { type: 'hermes-clients', count: 2 });
      lastChild?.emit('message', { type: 'hermes-clients', count: 1 });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(storedClients).toBe(1);
      expect(service.getHostToolsState()).toBe('connected');
      await service.stopHostBridge();
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles 30 s after the stack accepts a wake, instead of waiting out the parked retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const service = await loadService();
      await service.ensureHostBridgeStarted();
      lastChild?.emit('message', { type: 'hermes-clients', count: 4 });
      service.hostBridgeWakeAccepted();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(service.getHostToolsState()).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(service.getHostToolsState()).toBe('connected');
      expect(storedClients).toBe(4);
      await service.stopHostBridge();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Stop agent', () => {
  it('ends the bridge, answers calls in flight, and keeps it from starting', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    const child = lastChild;
    expect(await service.stopHostBridgeAgent(provisionHermes)).toEqual({ stopped: true });
    expect(child?.postMessage).toHaveBeenCalledWith({ type: 'stop', reason: expect.stringMatching(/Computer access is stopped/) });
    expect(service.getHostToolsState()).toBe('stopped');
    expect(sent.filter(([channel]) => channel === 'host-bridge:tools-state').at(-1)).toEqual(['host-bridge:tools-state', 'stopped']);
    await expect(service.ensureHostBridgeStarted()).rejects.toThrow(/Computer access is stopped/);
    await expect(service.openBoundaryBrowser()).rejects.toThrow(/Computer access is stopped/);
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it('stays stopped on the next launch until access is turned back on', async () => {
    agentStopped = true;
    const service = await loadService();
    await expect(service.ensureHostBridgeStarted()).rejects.toThrow(/stopped/);
    expect(fork).not.toHaveBeenCalled();
    expect(service.getHostBridgeAgentState()).toEqual({ stopped: true });
    expect(service.getHostToolsState()).toBe('stopped');

    expect(await service.resumeHostBridgeAgent(provisionHermes)).toEqual({ stopped: false });
    expect(fork).toHaveBeenCalledTimes(1);
    expect(service.getHostToolsState()).toBe('waiting');
    await service.stopHostBridge();
  });

  it('leaves stopped when access is turned back on, even if the bridge then fails to start', async () => {
    agentStopped = true;
    const service = await loadService();
    expect(service.getHostToolsState()).toBe('stopped');
    fork.mockImplementationOnce(() => {
      throw new Error('no utility process');
    });
    const state = await service.resumeHostBridgeAgent(provisionHermes);
    expect(state.error).toMatch(/no utility process/);
    expect(service.getHostToolsState()).toBe('off');
    expect(sent.filter(([channel]) => channel === 'host-bridge:tools-state').at(-1)).toEqual(['host-bridge:tools-state', 'off']);
  });

  it('refuses a tool call that reaches main after the stop', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    agentStopped = true;
    lastChild?.emit('message', { type: 'tool-call', id: 7, name: 'clipboard_read', args: {} });
    expect(lastChild?.postMessage).toHaveBeenCalledWith({
      type: 'tool-result',
      id: 7,
      result: { content: [{ type: 'text', text: expect.stringMatching(/stopped/) }], isError: true },
    });
    await service.stopHostBridge();
  });
});

describe('token rotation', () => {
  it('rotates both tokens on Stop agent and gives Hermes the new ones while access is off', async () => {
    const service = await loadService();
    const store = await import('../hostBridgeStore');
    await service.ensureHostBridgeStarted();
    const old = startTokens(lastChild);
    await service.stopHostBridgeAgent(provisionHermes);
    expect(provisionHermes).toHaveBeenCalledTimes(1);
    expect(await store.ensureHostBridgeToken('mcp')).not.toBe(old.mcpToken);
    expect(await store.ensureHostBridgeToken('browser')).not.toBe(old.browserToken);
  });

  it('turns access back on with a fresh bridge on the new tokens, then provisions and wakes Hermes', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    const old = startTokens(lastChild);
    await service.stopHostBridgeAgent(provisionHermes);
    provisionHermes.mockClear();

    expect(await service.resumeHostBridgeAgent(provisionHermes)).toEqual({ stopped: false });
    expect(fork).toHaveBeenCalledTimes(2);
    const fresh = startTokens(lastChild);
    expect(fresh.mcpToken).not.toBe(old.mcpToken);
    expect(fresh.browserToken).not.toBe(old.browserToken);
    expect(provisionHermes).toHaveBeenCalledTimes(1);
    await service.stopHostBridge();
  });

  it('says so when access is back on but Hermes did not get the tokens', async () => {
    agentStopped = true;
    provisionHermes.mockResolvedValueOnce({ success: false, error: 'No configured LLM connection to apply.' });
    const service = await loadService();
    expect(await service.resumeHostBridgeAgent(provisionHermes)).toEqual({
      stopped: false,
      hermesError: 'No configured LLM connection to apply.',
    });
    await service.stopHostBridge();
  });

  it('replaces the running bridge with one on new tokens, then re-provisions Hermes', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    const oldChild = lastChild;
    const old = startTokens(oldChild);
    const order: string[] = [];
    provisionHermes.mockImplementationOnce(async () => {
      order.push(`provision after ${fork.mock.calls.length} forks`);
      return { success: true };
    });

    expect(await service.rotateHostBridgeAgentTokens(provisionHermes)).toEqual({ success: true });
    expect(oldChild?.postMessage).toHaveBeenCalledWith({ type: 'stop', reason: expect.stringMatching(/new tokens/) });
    expect(lastChild).not.toBe(oldChild);
    const fresh = startTokens(lastChild);
    expect(fresh.mcpToken).not.toBe(old.mcpToken);
    expect(fresh.browserToken).not.toBe(old.browserToken);
    expect(order).toEqual(['provision after 2 forks']);
    expect(service.getHostToolsState()).toBe('waiting');
    await service.stopHostBridge();
  });

  it('reports a Hermes that did not take the new tokens', async () => {
    provisionHermes.mockResolvedValueOnce({ success: false, error: 'Assistant stack is not ready.' });
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    expect(await service.rotateHostBridgeAgentTokens(provisionHermes)).toEqual({
      success: false,
      error: 'Hermes didn’t get the new tokens: Assistant stack is not ready.',
    });
    await service.stopHostBridge();
  });

  it('reports a bridge that did not start on the new tokens, and leaves Hermes alone', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    fork.mockImplementationOnce(() => {
      const child = new FakeChild();
      child.postMessage.mockImplementation((message: { type: string }) => {
        if (message.type === 'start') setImmediate(() => child.emit('message', { type: 'start-failed', error: 'port in use' }));
      });
      return (lastChild = child);
    });
    const result = await service.rotateHostBridgeAgentTokens(provisionHermes);
    expect(result).toEqual({ success: false, error: expect.stringMatching(/tools didn’t start: .*port in use/) });
    expect(provisionHermes).not.toHaveBeenCalled();
    lastChild?.kill();
    await service.stopHostBridge();
  });

  it('while access is stopped, rotates and re-provisions Hermes without starting a bridge', async () => {
    agentStopped = true;
    const service = await loadService();
    expect(await service.rotateHostBridgeAgentTokens(provisionHermes)).toEqual({ success: true });
    expect(fork).not.toHaveBeenCalled();
    expect(provisionHermes).toHaveBeenCalledTimes(1);
  });
});

describe('calendar route', () => {
  const macAccount = (access: StoredCalendarAccount['access']): StoredCalendarAccount => ({
    slug: 'mac',
    name: 'This Mac',
    provider: 'mac',
    url: '',
    username: '',
    password: '',
    calendars: [],
    access,
    allowedCalendarIds: ['cal-1'],
    createdAt: '2026-11-01T00:00:00.000Z',
    lastCheck: null,
  });
  const postedOf = (type: string) =>
    lastChild?.postMessage.mock.calls.map(([message]) => message as { type: string }).filter((m) => m.type === type) ?? [];

  it('sends calendar tokens to a running bridge and to the next one it starts', async () => {
    const service = await loadService();
    service.setCalendarTokens({ 'token-a': 'hermes' });
    await service.ensureHostBridgeStarted();
    expect(postedOf('calendar-tokens')).toEqual([{ type: 'calendar-tokens', tokens: { 'token-a': 'hermes' } }]);
    service.setCalendarTokens({ 'token-b': 'work' });
    expect(postedOf('calendar-tokens').at(-1)).toEqual({ type: 'calendar-tokens', tokens: { 'token-b': 'work' } });
    await service.stopHostBridge();
  });

  it('answers calendar listings and calls from the Mac account as it is now', async () => {
    stubPlatform('darwin');
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    calendarAccounts = [macAccount({ hermes: 'read' })];

    lastChild?.emit('message', { type: 'calendar-tool-list', id: 1, agent: 'hermes' });
    lastChild?.emit('message', { type: 'calendar-tool-list', id: 2, agent: 'other' });
    const lists = postedOf('calendar-tool-list-result') as unknown as Array<{ id: number; tools: Array<{ name: string }> }>;
    expect(lists.find((m) => m.id === 1)?.tools).toHaveLength(8);
    expect(lists.find((m) => m.id === 2)?.tools).toEqual([]);

    lastChild?.emit('message', { type: 'calendar-tool-call', id: 3, agent: 'hermes', name: 'caldav_list_calendars', args: {} });
    await waitFor(() => postedOf('tool-result').length === 1);
    const [result] = postedOf('tool-result') as unknown as Array<{ id: number; result: { content: Array<{ text: string }>; isError?: boolean } }>;
    expect(result.id).toBe(3);
    expect(result.result.isError).toBeFalsy();
    expect(JSON.parse(result.result.content[0].text).data).toEqual([{ name: 'Work', writable: true }]);

    // Access is read again on every call.
    calendarAccounts = [macAccount({ hermes: 'off' })];
    lastChild?.emit('message', { type: 'calendar-tool-call', id: 4, agent: 'hermes', name: 'caldav_list_calendars', args: {} });
    await waitFor(() => postedOf('tool-result').length === 2);
    expect((postedOf('tool-result')[1] as unknown as { result: { isError: boolean } }).result.isError).toBe(true);
    await service.stopHostBridge();
  });

  it('lists no calendar tools off macOS, whatever account is stored', async () => {
    stubPlatform('win32');
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    calendarAccounts = [macAccount({ hermes: 'read' })];
    lastChild?.emit('message', { type: 'calendar-tool-list', id: 1, agent: 'hermes' });
    expect(postedOf('calendar-tool-list-result')).toEqual([{ type: 'calendar-tool-list-result', id: 1, tools: [] }]);
    await service.stopHostBridge();
  });

  it('answers an empty tool list at once when the account can’t be read', async () => {
    stubPlatform('darwin');
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    calendarStoreFails = true;
    lastChild?.emit('message', { type: 'calendar-tool-list', id: 5, agent: 'hermes' });
    expect(postedOf('calendar-tool-list-result')).toEqual([{ type: 'calendar-tool-list-result', id: 5, tools: [] }]);
    const logged = debugLog.mock.calls.find(([, message]) => message === 'calendar tool list failed');
    expect(logged?.[2]).toEqual({ agent: 'hermes', error: 'Error' });
    await service.stopHostBridge();
  });

  it('logs a tool name only when it is a calendar tool', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    calendarAccounts = [macAccount({ hermes: 'read' })];
    const odd = 'x'.repeat(5_000);
    lastChild?.emit('message', { type: 'calendar-tool-call', id: 6, agent: 'hermes', name: odd, args: {} });
    lastChild?.emit('message', { type: 'calendar-tool-call', id: 7, agent: 'hermes', name: 'caldav_get_events', args: {} });
    await waitFor(() => postedOf('tool-result').length === 2);
    const tools = debugLog.mock.calls
      .filter(([, message]) => message === 'calendar tool call')
      .map(([, , data]) => (data as { tool: string }).tool);
    expect(tools.sort()).toEqual(['caldav_get_events', 'unknown']);
    expect(JSON.stringify(debugLog.mock.calls)).not.toContain(odd);
    await service.stopHostBridge();
  });

  it('refuses a calendar call that reaches main after Stop agent', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    calendarAccounts = [macAccount({ hermes: 'read' })];
    agentStopped = true;
    lastChild?.emit('message', { type: 'calendar-tool-call', id: 9, agent: 'hermes', name: 'caldav_list_calendars', args: {} });
    expect(lastChild?.postMessage).toHaveBeenCalledWith({
      type: 'tool-result',
      id: 9,
      result: { content: [{ type: 'text', text: expect.stringMatching(/stopped/) }], isError: true },
    });
    expect(helperRequest).not.toHaveBeenCalled();
    await service.stopHostBridge();
  });
});

describe('credential client files (ADR 0065)', () => {
  let secrets: string;

  beforeEach(() => {
    secrets = fs.mkdtempSync(`${appDir}/secrets-`);
  });

  const tokenFile = () => `${secrets}/boundary.token`;
  const urlFile = () => `${secrets}/boundary.url`;
  const read = (file: string) => fs.readFileSync(file, 'utf8').trim();
  const startMessage = (child: FakeChild | null) =>
    child?.postMessage.mock.calls.map(([message]) => message).find((message) => message.type === 'start') as unknown as {
      credentialTokens: string[];
      browserToken: string;
    };
  const tokenMessages = (child: FakeChild | null) =>
    (child?.postMessage.mock.calls.map(([message]) => message) ?? []).filter((message) => message.type === 'credential-tokens') as unknown as Array<{
      tokens: string[];
    }>;

  async function startWithFolder(folder: string | null = secrets) {
    credentialFolder = folder;
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    // Writes are chained: a refresh resolves once every earlier one has landed.
    await service.refreshCredentialClientFiles();
    return service;
  }

  it('writes the endpoint and a token of its own once the bridge is ready', async () => {
    const service = await startWithFolder();
    const start = startMessage(lastChild);
    expect(start.credentialTokens).toHaveLength(1);
    expect(read(tokenFile())).toBe(start.credentialTokens[0]);
    expect(start.credentialTokens[0]).not.toBe(start.browserToken);
    expect(read(urlFile())).toBe('ws://host.docker.internal:2/devtools/browser/credentials');
    expect(fs.statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(await service.currentCredentialClientTokens()).toEqual(start.credentialTokens);
    await service.stopHostBridge();
  });

  it('rotates the token on its own schedule, without touching the agent token or restarting', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      const service = await startWithFolder();
      const first = read(tokenFile());
      const agentToken = startMessage(lastChild).browserToken;
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      await service.refreshCredentialClientFiles();
      const second = read(tokenFile());
      expect(second).not.toBe(first);
      expect(tokenMessages(lastChild).at(-1)?.tokens).toEqual([second, first]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tokenMessages(lastChild).at(-1)?.tokens).toEqual([second]);
      expect(fork).toHaveBeenCalledTimes(1);
      expect(startMessage(lastChild).browserToken).toBe(agentToken);
      await service.stopHostBridge();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rewrites both files when a new bridge comes up on another port', async () => {
    const service = await startWithFolder();
    const first = read(tokenFile());
    await service.rotateHostBridgeAgentTokens(provisionHermes);
    // The bridge was replaced; the first one's files went with it.
    nextBrowserPort = 3;
    await service.rotateHostBridgeAgentTokens(provisionHermes);
    await service.refreshCredentialClientFiles();
    expect(read(urlFile())).toBe('ws://host.docker.internal:3/devtools/browser/credentials');
    expect(read(tokenFile())).not.toBe(first);
    expect(read(tokenFile())).toBe(startMessage(lastChild).credentialTokens[0]);
    await service.stopHostBridge();
  });

  it('removes both files on quit, on Stop agent and when the bridge exits', async () => {
    let service = await startWithFolder();
    await service.stopHostBridge();
    expect(fs.readdirSync(secrets)).toEqual([]);

    vi.resetModules();
    service = await startWithFolder();
    await service.stopHostBridgeAgent(provisionHermes);
    expect(fs.readdirSync(secrets)).toEqual([]);
    agentStopped = false;

    vi.resetModules();
    service = await startWithFolder();
    expect(fs.readdirSync(secrets)).toHaveLength(2);
    lastChild?.emit('exit', 1);
    await service.refreshCredentialClientFiles();
    expect(fs.readdirSync(secrets)).toEqual([]);
    expect(await service.currentCredentialClientTokens()).toEqual([]);
    await service.stopHostBridge();
  });

  it("writes nothing when the add-on isn't set up or there is no stack", async () => {
    const missing = `${secrets}/not-there`;
    let service = await startWithFolder(missing);
    expect(fs.existsSync(missing)).toBe(false);
    await service.stopHostBridge();
    vi.resetModules();
    service = await startWithFolder(null);
    await service.stopHostBridge();
    expect(fs.readdirSync(secrets)).toEqual([]);
  });

  it('never logs the token or the endpoint', async () => {
    const service = await startWithFolder();
    const token = read(tokenFile());
    const url = read(urlFile());
    await service.stopHostBridge();
    const logged = JSON.stringify(debugLog.mock.calls);
    expect(logged).toContain('credential client files');
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(url);
    expect(logged).not.toContain(secrets);
  });
});

describe('integration keys (ADR 0082)', () => {
  const postedOf = (type: string) =>
    lastChild?.postMessage.mock.calls.map(([message]) => message as { type: string }).filter((m) => m.type === type) ?? [];
  const binding = { name: 'A_KEY', host: 'api.example.com', placement: { kind: 'bearer' as const }, placeholder: 'bdk_a', key: 'k' };

  it('sends bindings to a running bridge and to the next one it starts', async () => {
    const service = await loadService();
    service.setIntegrationKeyBindings([binding]);
    await service.ensureHostBridgeStarted();
    expect(postedOf('integration-keys')).toContainEqual({ type: 'integration-keys', bindings: [binding] });
    service.setIntegrationKeyBindings([]);
    expect(postedOf('integration-keys').at(-1)).toEqual({ type: 'integration-keys', bindings: [] });
    await service.stopHostBridge();
  });

  it('writes keys-request lines to the audit log with metadata only', async () => {
    const service = await loadService();
    await service.ensureHostBridgeStarted();
    const auditFile = `${appDir}/host-bridge/audit.jsonl`;
    fs.rmSync(auditFile, { force: true });
    lastChild?.emit('message', {
      type: 'keys-request',
      line: { name: 'A_KEY', host: 'api.example.com', method: 'GET', status: 200, bytesIn: 0, bytesOut: 12 },
    });
    lastChild?.emit('message', {
      type: 'keys-request',
      line: { name: 'A_KEY', host: '', method: 'GET', status: 401, bytesIn: 0, bytesOut: 0, refused: 'placeholder' },
    });
    const entries = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toEqual([
      expect.objectContaining({ tool: 'integration_key', decision: 'allowed', args: { name: 'A_KEY', host: 'api.example.com', method: 'GET', bytesIn: 0, bytesOut: 12 }, outcome: '200' }),
      expect.objectContaining({ tool: 'integration_key', decision: 'denied', args: { name: 'A_KEY', host: '', method: 'GET', bytesIn: 0, bytesOut: 0, refused: 'placeholder' }, outcome: '401' }),
    ]);
    await service.stopHostBridge();
  });
});

describe('integration keys on bridge start (ADR 0082 §4)', () => {
  const postedOf = (type: string) =>
    lastChild?.postMessage.mock.calls.map(([message]) => message as { type: string }).filter((m) => m.type === type) ?? [];
  const keysEnv = () => fs.readFileSync(`${appDir}/assistant-stack/integration-keys/keys.env`, 'utf8');

  it('rewrites keys.env and pushes bindings on bridge ready', async () => {
    const service = await loadService();
    nextMcpPort = 4100;
    await service.ensureHostBridgeStarted();
    await waitFor(() => fs.existsSync(`${appDir}/assistant-stack/integration-keys/keys.env`) && keysEnv().includes(':4100/keys'));
    await waitFor(() => postedOf('integration-keys').length >= 2);
    await service.stopHostBridge();

    // The next launch's bridge lands on another port.
    vi.resetModules();
    const next = await loadService();
    nextMcpPort = 4200;
    await next.ensureHostBridgeStarted();
    await waitFor(() => keysEnv().includes('BOUNDARY_KEYS_URL=http://host.docker.internal:4200/keys'));
    await waitFor(() => postedOf('integration-keys').length >= 2);
    await next.stopHostBridge();
  });
});
