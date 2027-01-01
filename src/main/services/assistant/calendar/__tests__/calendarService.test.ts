import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dataRoot: '',
  compose: vi.fn(),
  writeHermesEntries: vi.fn(),
  composeWithInput: vi.fn(),
  requestMcp: vi.fn(),
  reloadMcp: vi.fn(),
  storeData: {} as Record<string, unknown>,
  /** `listing:<calendars stored>` when the bridge listing is synced, `reload` for the session's reloadMcp. */
  events: [] as string[],
  /** Cron fence marks (`owed:<profile>`), fence runs (`fence`) and `reload`, in order. */
  fence: [] as string[],
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: (): Electron.BrowserWindow[] => [] },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => Buffer.from(`enc:${s}`),
    decryptStringAsync: async (b: Buffer) => ({ result: b.toString().slice(4), shouldReEncrypt: false }),
  },
}));

vi.mock('electron-store', () => ({
  default: class {
    constructor(opts: { defaults: Record<string, unknown> }) {
      Object.assign(h.storeData, structuredClone(opts.defaults));
    }
    get(key: string) {
      return structuredClone(h.storeData[key]);
    }
    set(key: string, value: unknown) {
      h.storeData[key] = structuredClone(value);
    }
  },
}));

vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

vi.mock('../../../stackHost/activeStack', async () => {
  const { localStackFiles } = await import('../../../stackHost/localStackHost');
  return {
    getStackFiles: () => localStackFiles({ stackRoot: path.dirname(h.dataRoot), userContentRoot: () => h.dataRoot }),
  };
});

vi.mock('../../AssistantStackService', () => ({
  isAssistantStackReady: async () => true,
  getAssistantStackAccess: () => ({
    compose: h.compose,
    composeWithInput: h.composeWithInput,
    writeHermesEntries: h.writeHermesEntries,
    dataRoot: h.dataRoot,
  }),
}));

vi.mock('../../hermes/hermesAgentStore', () => ({
  builtinAgentDisplayName: () => 'Hermes',
  listStoredAgents: () => [
    { slug: 'assistant', displayName: 'Hermes', builtIn: true },
    { slug: 'researcher', displayName: 'Researcher', builtIn: false },
  ],
}));

vi.mock('../../hermes/hermesAgents', () => ({
  resolveProfileForAgent: (slug: string) => (slug === 'assistant' ? null : slug),
}));

vi.mock('../../../hostBridge/hostBridgeService', () => ({
  syncHostToolListing: () => h.events.push(`listing:${(h.storeData.accounts as unknown[]).length}`),
}));

vi.mock('../../hermesCronFence', () => ({
  noteCronFenceOwed: (profile: string) => h.fence.push(`owed:${profile}`),
  runOwedCronFence: async () => {
    h.fence.push('fence');
  },
}));

vi.mock('../../hermes/hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({ requestMcp: h.requestMcp, reloadMcp: h.reloadMcp }),
}));

import {
  connectCalendar,
  listCalendars,
  recheckAllCalendars,
  recheckCalendar,
  removeCalendar,
  replaceCalendarPassword,
  resetCalendarServiceForTests,
  runDailyCalendarCheck,
  setCalendarAccess,
  syncMacCalendarTokensAtLaunch,
  testCalendarSignIn,
} from '../calendarService';
import { serial } from '../calendarCommon';
import { persistDebugLog } from '../../../../persistDebugLog';
import { CALDAV_CHANGE_TOOLS, CALDAV_READ_TOOLS, MCP_READ_TOOLS_OVERLAY } from '../calendarModel';

const PW = 'abcd-efgh-ijkl-mnop';
const OK_PROBE =
  'CALDAV_PROBE {"status": "ok", "url": "https://caldav.icloud.com/", "calendars": [{"name": "Home", "url": "https://caldav.icloud.com/1/home/"}]}';

const RECREATE = '--profile calendar up -d --no-deps --force-recreate --wait --wait-timeout 60 caldav-mcp';

function envOf(profile: string): string {
  const file =
    profile === ''
      ? path.join(h.dataRoot, 'hermes', '.env')
      : path.join(h.dataRoot, 'hermes', 'profiles', profile, '.env');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/** The calendar entry writes: profile ('' is the default), key and entry. */
function configSets(): Array<{ profile: string; key: string; entry: Record<string, unknown> }> {
  return h.writeHermesEntries.mock.calls.flatMap(([profile, entries]) =>
    (entries as Array<[string, Record<string, unknown>]>).map(([key, entry]) => ({ profile: profile as string, key, entry }))
  );
}

function connect(access: Record<string, 'off' | 'read' | 'change'>) {
  return connectCalendar({
    name: 'Personal',
    provider: 'icloud',
    url: '',
    username: 'sam@example.com',
    password: PW,
    access,
  });
}

beforeEach(() => {
  h.dataRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-svc-')), 'data');
  fs.mkdirSync(path.join(h.dataRoot, 'hermes', 'profiles', 'researcher'), { recursive: true });
  fs.writeFileSync(path.join(h.dataRoot, 'hermes', '.env'), 'OPENAI_API_KEY=x\n');
  h.storeData.accounts = [];
  // A start kept from an earlier test would skip the `up -d` a test may look for.
  resetCalendarServiceForTests();
  h.compose.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
  h.writeHermesEntries.mockReset().mockResolvedValue(undefined);
  h.composeWithInput.mockReset().mockResolvedValue({ stdout: OK_PROBE, stderr: '', code: 0 });
  h.events = [];
  h.fence = [];
  h.requestMcp.mockReset().mockImplementation(async (method: string) =>
    method === 'mcp.servers.status'
      ? { servers: [{ name: 'calendar-personal', connected: true, status: 'connected', tools: 18 }] }
      : { ok: true, removed: true }
  );
  h.reloadMcp.mockReset().mockImplementation(async () => {
    h.events.push('reload');
    h.fence.push('reload');
  });
});

afterEach(() => {
  fs.rmSync(path.dirname(h.dataRoot), { recursive: true, force: true });
});

describe('testCalendarSignIn', () => {
  it('starts the calendar service and sends the password only on stdin', async () => {
    const result = await testCalendarSignIn({ provider: 'icloud', url: '', username: 'sam@example.com', password: PW });
    expect(result.status).toBe('ok');
    const [args, input] = h.composeWithInput.mock.calls[0] as [string[], string];
    expect(args.join(' ')).not.toContain(PW);
    expect(input).toContain(PW);
    expect(h.compose.mock.calls.some(([a]) => (a as string[]).join(' ') === '--profile calendar up -d caldav-mcp')).toBe(true);
  });

  it('refuses a password Hermes would change before running anything', async () => {
    const result = await testCalendarSignIn({ provider: 'icloud', url: '', username: 'sam', password: 'pa$$word' });
    expect(result).toMatchObject({ status: 'error' });
    expect(h.composeWithInput).not.toHaveBeenCalled();
  });
});

describe('connectCalendar', () => {
  it('gives only the agents with access the entry and the password', async () => {
    const result = await connect({ assistant: 'read', researcher: 'off' });
    expect(result).toMatchObject({ success: true, account: { slug: 'personal', passwordTail: 'mnop' } });
    expect(result.error).toBeUndefined();

    expect(envOf('')).toContain(`BOUNDARY_CALENDAR_PERSONAL_PASSWORD=${PW}`);
    expect(envOf('')).toContain('OPENAI_API_KEY=x');
    expect(envOf('researcher')).not.toContain('BOUNDARY_CALENDAR');

    const sets = configSets();
    expect(sets).toHaveLength(1);
    expect(sets[0].key).toBe('mcp_servers.calendar-personal');
    expect(sets[0].profile).toBe('');
    expect(sets[0].entry).toMatchObject({ trust: 'untrusted', headers: { 'X-Caldav-Url': 'https://caldav.icloud.com/' } });
    expect(JSON.stringify(sets[0].entry)).not.toContain(PW);
    expect(h.reloadMcp).toHaveBeenCalled();
  });

  it('writes no read_tools on a stack without the overlay, where every calendar tool asks', async () => {
    await connect({ assistant: 'read' });
    expect(configSets()[0].entry).not.toHaveProperty('read_tools');
  });

  it('lists the read tools on a stack with the overlay, so reads stop asking (CR 0059 R1)', async () => {
    const overlay = path.join(path.dirname(h.dataRoot), MCP_READ_TOOLS_OVERLAY);
    fs.mkdirSync(path.dirname(overlay), { recursive: true });
    fs.writeFileSync(overlay, '# overlay\n');
    await connect({ assistant: 'change' });
    expect(configSets()[0].entry).toMatchObject({
      trust: 'untrusted',
      read_tools: [...CALDAV_READ_TOOLS],
      tools: { include: [...CALDAV_READ_TOOLS, ...CALDAV_CHANGE_TOOLS] },
    });
  });

  it('drops offer_setup from the bridge listing before the reload that re-lists it (3.2)', async () => {
    await connect({ assistant: 'read' });
    expect(h.events).toEqual(['listing:1', 'reload']);
  });

  it('leaves the listing alone when the sign-in is rejected', async () => {
    h.composeWithInput.mockResolvedValue({ stdout: 'CALDAV_PROBE {"status": "rejected"}', stderr: '', code: 0 });
    await connect({ assistant: 'read' });
    expect(h.events).toEqual([]);
  });

  it('gives Read only the query tools and Read and change all 14, every entry untrusted', async () => {
    await connect({ assistant: 'change', researcher: 'read' });
    const sets = configSets();
    expect(sets).toHaveLength(2);
    const byProfile = Object.fromEntries(sets.map((s) => [s.profile === '' ? 'default' : s.profile, s.entry]));
    expect(byProfile.default).toMatchObject({ trust: 'untrusted', tools: { include: [...CALDAV_READ_TOOLS, ...CALDAV_CHANGE_TOOLS] } });
    expect(byProfile.researcher).toMatchObject({ trust: 'untrusted', tools: { include: [...CALDAV_READ_TOOLS] } });
    expect(envOf('researcher')).toContain(`BOUNDARY_CALENDAR_PERSONAL_PASSWORD=${PW}`);
  });

  it('ignores access levels it doesn’t know', async () => {
    await connect({ assistant: 'admin' as never });
    expect(configSets()).toHaveLength(0);
    expect(envOf('')).not.toContain('BOUNDARY_CALENDAR');
  });

  it('records when the sign-in last worked', async () => {
    const result = await connect({ assistant: 'read' });
    expect(result.account?.lastOkAt).toBeTruthy();
  });

  it('saves nothing when the server rejects the sign-in', async () => {
    h.composeWithInput.mockResolvedValue({ stdout: 'CALDAV_PROBE {"status": "rejected"}', stderr: '', code: 0 });
    const result = await connect({ assistant: 'read' });
    expect(result.success).toBe(false);
    expect(result.account).toBeUndefined();
    expect(envOf('')).not.toContain('BOUNDARY_CALENDAR');
  });

  it('refuses a second calendar with the same name', async () => {
    await connect({ assistant: 'read' });
    const again = await connect({ assistant: 'read' });
    expect(again).toMatchObject({ success: false, error: 'You already have a calendar called Personal.' });
  });

  it('says so when Hermes hasn’t connected yet', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    h.requestMcp.mockImplementation(async (method: string) =>
      method === 'mcp.servers.status' ? { servers: [{ name: 'calendar-personal', connected: false, status: 'failed', tools: 0 }] } : { ok: true, removed: true }
    );
    let settled = false;
    const pending = connect({ assistant: 'read' }).finally(() => {
      settled = true;
    });
    // The service reads and writes real files before it starts polling, and under load that
    // takes any number of event-loop turns. Move the clock only while the service waits on a
    // timer, so the fake clock can't run past the poll deadline before polling starts.
    try {
      while (!settled) {
        if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
        else await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      vi.useRealTimers();
    }
    const result = await pending;
    expect(result.success).toBe(true);
    expect(result.error).toMatch(/couldn’t connect to Personal/);
  });
});

describe('setCalendarAccess', () => {
  it('turning an agent off removes its entry and its password', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    expect(envOf('researcher')).toContain('BOUNDARY_CALENDAR_PERSONAL_PASSWORD');

    const result = await setCalendarAccess({ slug: 'personal', access: { assistant: 'read', researcher: 'off' } });
    expect(result.success).toBe(true);
    expect(h.requestMcp).toHaveBeenCalledWith('mcp.servers.remove', { profile: 'researcher', name: 'calendar-personal' });
    expect(envOf('researcher')).not.toContain('BOUNDARY_CALENDAR');
    expect(envOf('')).toContain('BOUNDARY_CALENDAR_PERSONAL_PASSWORD');
  });

  it('pins the cron list again on the agent that lost its entry, before the reload (CR 0036)', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    h.fence = [];
    await setCalendarAccess({ slug: 'personal', access: { assistant: 'read', researcher: 'off' } });
    expect(h.fence).toEqual(['owed:researcher', 'fence', 'reload']);
  });

  it('still fences when a grant fails partway', async () => {
    await connect({ assistant: 'read' });
    h.fence = [];
    h.writeHermesEntries.mockRejectedValueOnce(new Error('apply failed'));
    const result = await setCalendarAccess({ slug: 'personal', access: { assistant: 'read', researcher: 'read' } });
    expect(result.success).toBe(false);
    expect(h.fence).toEqual(['fence']);
  });
});

describe('scheduled jobs (CR 0036 R3)', () => {
  function caldavManifest(permissions: Record<string, unknown>): void {
    const dir = path.join(path.dirname(h.dataRoot), 'addons', 'caldav');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'addon.json'), JSON.stringify({ name: 'caldav', permissions }));
  }

  function fenceMarks(): Record<string, unknown> {
    return Object.fromEntries(configSets().map(({ profile, entry }) => [profile || 'default', entry.cron_fence]));
  }

  it('writes allowed for an agent turned on and fenced for the rest', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    expect(fenceMarks()).toEqual({ default: 'fenced', researcher: 'fenced' });
    h.writeHermesEntries.mockClear();
    const result = await setCalendarAccess({
      slug: 'personal',
      access: { assistant: 'read', researcher: 'read' },
      scheduledJobs: ['researcher'],
    });
    expect(result.success).toBe(true);
    expect(result.account?.scheduledJobs).toEqual(['researcher']);
    expect(fenceMarks()).toEqual({ default: 'fenced', researcher: 'allowed' });
  });

  it('keeps the saved list on a change that leaves it out, so a rewrite keeps the mark', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    await setCalendarAccess({ slug: 'personal', access: { assistant: 'read', researcher: 'read' }, scheduledJobs: ['researcher'] });
    h.writeHermesEntries.mockClear();
    await setCalendarAccess({ slug: 'personal', access: { assistant: 'change', researcher: 'read' } });
    expect(fenceMarks()).toEqual({ default: 'fenced', researcher: 'allowed' });
  });

  it('drops an agent whose access goes off, and agents it doesn\'t know', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    const result = await setCalendarAccess({
      slug: 'personal',
      access: { assistant: 'read', researcher: 'off' },
      scheduledJobs: ['researcher', 'stranger', 'assistant'],
    });
    expect(result.account?.scheduledJobs).toEqual(['assistant']);
  });

  it('drops a slug that names an Object.prototype member', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    const result = await setCalendarAccess({
      slug: 'personal',
      access: { assistant: 'read', researcher: 'read' },
      scheduledJobs: ['constructor', 'toString', '__proto__', 'researcher'],
    });
    expect(result.account?.scheduledJobs).toEqual(['researcher']);
  });

  it('is offered only when the stack\'s CalDAV add-on lets clients allow it in cron', async () => {
    await connect({ assistant: 'read' });
    expect((await listCalendars()).scheduledJobsAvailable).toBeUndefined();
    caldavManifest({ cron: false });
    expect((await listCalendars()).scheduledJobsAvailable).toBeUndefined();
    caldavManifest({ cron: false, cronClientAllow: true });
    expect((await listCalendars()).scheduledJobsAvailable).toBe(true);
    // Stack v0.3.26 leaves a false `cron` out of its manifests.
    caldavManifest({ cronClientAllow: true });
    expect((await listCalendars()).scheduledJobsAvailable).toBe(true);
    for (const cron of [true, 'ro', null]) {
      caldavManifest({ cron, cronClientAllow: true });
      expect((await listCalendars()).scheduledJobsAvailable).toBeUndefined();
    }
  });

  it('tells the panel reads don\'t ask only on a stack with the read_tools overlay', async () => {
    expect((await listCalendars()).readsWithoutAsking).toBeUndefined();
    const overlay = path.join(path.dirname(h.dataRoot), MCP_READ_TOOLS_OVERLAY);
    fs.mkdirSync(path.dirname(overlay), { recursive: true });
    fs.writeFileSync(overlay, '# overlay\n');
    expect((await listCalendars()).readsWithoutAsking).toBe(true);
  });
});

describe('removeCalendar', () => {
  it('clears every profile and stops the calendar service with the last account', async () => {
    await connect({ assistant: 'read' });
    h.requestMcp.mockImplementation(async (method: string, params: { profile?: string }) => {
      if (method === 'mcp.servers.remove' && params.profile === 'researcher') {
        const { JsonRpcGatewayError } = await import('../../hermes/vendor/json-rpc-channel');
        throw new JsonRpcGatewayError("server 'calendar-personal' not found", { code: 4064 });
      }
      return { ok: true, removed: true };
    });
    const result = await removeCalendar({ slug: 'personal' });
    expect(result.success).toBe(true);
    expect(envOf('')).not.toContain('BOUNDARY_CALENDAR');
    expect(envOf('')).toContain('OPENAI_API_KEY=x');
    expect(h.compose.mock.calls.some(([a]) => (a as string[]).join(' ') === '--profile calendar rm -sf caldav-mcp')).toBe(true);
  });

  it('lists offer_setup again before reloading once the last calendar goes', async () => {
    await connect({ assistant: 'read' });
    h.events = [];
    await removeCalendar({ slug: 'personal' });
    expect(h.events).toEqual(['listing:0', 'reload']);
  });

  it('fences the profiles whose entry went, but not one that had none, before the reload', async () => {
    await connect({ assistant: 'read' });
    h.fence = [];
    h.requestMcp.mockImplementation(async (method: string, params: { profile?: string }) => {
      if (method === 'mcp.servers.remove' && params.profile === 'researcher') {
        const { JsonRpcGatewayError } = await import('../../hermes/vendor/json-rpc-channel');
        throw new JsonRpcGatewayError("server 'calendar-personal' not found", { code: 4064 });
      }
      return { ok: true, removed: true };
    });
    await removeCalendar({ slug: 'personal' });
    expect(h.fence).toEqual(['owed:', 'fence', 'reload']);
  });

  // caldav-mcp keeps a signed-in client for an hour, so a calendar connected again with a new
  // password would go on using the old one.
  describe('while another CalDAV calendar stays', () => {
    /** Records each compose call in `h.events`, with how many profiles still hold the password. */
    const recordCompose = () =>
      h.compose.mockClear().mockImplementation(async (args: string[]) => {
        const holding = ['', 'researcher'].filter((p) => envOf(p).includes('BOUNDARY_CALENDAR_PERSONAL_PASSWORD'));
        h.events.push(`${args.join(' ')} (${holding.length} hold it)`);
        return { stdout: '', stderr: '' };
      });
    const RECREATED = `${RECREATE} (0 hold it)`;

    beforeEach(async () => {
      await connect({ assistant: 'read', researcher: 'read' });
      await connectCalendar({ name: 'Work', provider: 'icloud', url: '', username: 'work@example.com', password: PW, access: {} });
      h.events = [];
      recordCompose();
    });

    it('recreates only caldav-mcp, once no agent has the calendar and Hermes has let go of it', async () => {
      expect(await removeCalendar({ slug: 'personal' })).toEqual({ success: true });
      expect(h.events).toEqual(['listing:1', 'reload', RECREATED]);
    });

    it('is still a finished removal when the recreate fails, with a warning, and the next test starts the service', async () => {
      h.compose.mockReset().mockResolvedValue({ stdout: '', stderr: '' }).mockRejectedValueOnce(new Error('unhealthy'));
      const result = await removeCalendar({ slug: 'personal' });
      expect(result.success).toBe(true);
      expect(result.error).toMatch(/calendar service didn’t restart/);
      expect((await listCalendars()).accounts.map((a) => a.slug)).toEqual(['work']);

      h.compose.mockClear();
      await recheckCalendar({ slug: 'work' });
      expect(h.compose.mock.calls.map(([a]) => (a as string[]).join(' '))).toEqual(['--profile calendar up -d caldav-mcp']);
    });

    // Removing it again finds no account and does nothing, so this is the only chance.
    it('recreates even when the reload fails', async () => {
      h.reloadMcp.mockRejectedValueOnce(new Error('did not connect'));
      expect((await removeCalendar({ slug: 'personal' })).success).toBe(false);
      expect(h.events).toEqual(['listing:1', RECREATED]);
    });

    it('recreates nothing when an agent couldn’t be cleared, since the calendar is still connected', async () => {
      h.requestMcp.mockRejectedValue(new Error('gateway down'));
      expect((await removeCalendar({ slug: 'personal' })).success).toBe(false);
      expect(h.events).toEqual([]);
      expect((await listCalendars()).accounts).toHaveLength(2);
    });
  });
});

const REJECTED = { stdout: 'CALDAV_PROBE {"status": "rejected"}', stderr: '', code: 0 };

describe('sign-in checks', () => {
  it('a rejected check turns the account red and keeps the date it last worked', async () => {
    const connected = await connect({ assistant: 'read' });
    const workedAt = connected.account?.lastOkAt;
    h.composeWithInput.mockResolvedValue(REJECTED);
    const result = await recheckCalendar({ slug: 'personal' });
    expect(result.account?.lastCheck?.status).toBe('rejected');
    expect(result.account?.lastOkAt).toBe(workedAt);
  });

  it('doesn’t record a check that couldn’t run', async () => {
    await connect({ assistant: 'read' });
    h.composeWithInput.mockResolvedValue({ stdout: '', stderr: 'boom', code: 1 });
    const result = await recheckCalendar({ slug: 'personal' });
    expect(result.success).toBe(false);
    expect((h.storeData.accounts as Array<{ lastCheck: { status: string } }>)[0].lastCheck.status).toBe('ok');
  });

  it('the tab-open check tests every account', async () => {
    await connect({ assistant: 'read' });
    h.composeWithInput.mockClear().mockResolvedValue(REJECTED);
    const result = await recheckAllCalendars();
    expect(h.composeWithInput).toHaveBeenCalledTimes(1);
    expect(result.accounts[0].lastCheck?.status).toBe('rejected');
  });

  it('the daily check skips accounts checked within the day', async () => {
    await connect({ assistant: 'read' });
    h.composeWithInput.mockClear().mockResolvedValue(REJECTED);
    await runDailyCalendarCheck(Date.now() + 60 * 60_000);
    expect(h.composeWithInput).not.toHaveBeenCalled();

    await runDailyCalendarCheck(Date.now() + 25 * 60 * 60_000);
    expect(h.composeWithInput).toHaveBeenCalledTimes(1);
    expect((h.storeData.accounts as Array<{ lastCheck: { status: string } }>)[0].lastCheck.status).toBe('rejected');
  });
});

describe('replaceCalendarPassword', () => {
  const NEW_PW = 'qrst-uvwx-yzab-cdef';

  it('writes nothing when the new password is rejected', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    h.composeWithInput.mockResolvedValue(REJECTED);
    h.reloadMcp.mockClear();
    const result = await replaceCalendarPassword({ slug: 'personal', password: NEW_PW });
    expect(result).toMatchObject({ success: false, error: 'The server didn’t accept that password.' });
    expect(envOf('')).toContain(`BOUNDARY_CALENDAR_PERSONAL_PASSWORD=${PW}`);
    expect(h.reloadMcp).not.toHaveBeenCalled();
  });

  it('re-provisions every agent with access and reloads, without restarting Hermes', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    h.composeWithInput.mockResolvedValue(REJECTED);
    await recheckCalendar({ slug: 'personal' });

    h.composeWithInput.mockResolvedValue({ stdout: OK_PROBE, stderr: '', code: 0 });
    h.reloadMcp.mockClear();
    h.compose.mockClear();
    const result = await replaceCalendarPassword({ slug: 'personal', password: NEW_PW });
    expect(result).toMatchObject({ success: true, account: { passwordTail: 'cdef', lastCheck: { status: 'ok' } } });
    for (const profile of ['', 'researcher']) {
      expect(envOf(profile)).toContain(`BOUNDARY_CALENDAR_PERSONAL_PASSWORD=${NEW_PW}`);
      expect(envOf(profile)).not.toContain(PW);
    }
    expect(h.reloadMcp).toHaveBeenCalled();
    expect(h.compose.mock.calls.some(([a]) => (a as string[]).includes('restart'))).toBe(false);
    expect(configSets().every((s) => !JSON.stringify(s.entry).includes(NEW_PW))).toBe(true);
  });

  const composeCalls = () => h.compose.mock.calls.map(([a]) => (a as string[]).join(' '));

  // caldav-mcp keeps a signed-in client for an hour, keyed by address and username only.
  it('recreates only caldav-mcp, once every agent has the new password and before Hermes reconnects', async () => {
    await connect({ assistant: 'read', researcher: 'read' });
    h.events = [];
    h.compose.mockClear().mockImplementation(async (args: string[]) => {
      if (args.includes('--force-recreate')) {
        const updated = ['', 'researcher'].filter((p) => envOf(p).includes(NEW_PW));
        h.events.push(`recreate:${updated.length}`);
      }
      return { stdout: '', stderr: '' };
    });
    const result = await replaceCalendarPassword({ slug: 'personal', password: NEW_PW });
    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(composeCalls()).toEqual([RECREATE]);
    expect(h.events).toEqual(['recreate:2', 'reload']);
  });

  it('leaves the calendar service alone when the new password is rejected or access changes', async () => {
    await connect({ assistant: 'read' });
    h.compose.mockClear();
    await setCalendarAccess({ slug: 'personal', access: { assistant: 'change' } });
    h.composeWithInput.mockResolvedValue(REJECTED);
    await replaceCalendarPassword({ slug: 'personal', password: NEW_PW });
    expect(composeCalls()).toEqual([]);
  });

  it('still reloads when the recreate fails, says agents may be refused, and starts the service on the next try', async () => {
    await connect({ assistant: 'read' });
    h.events = [];
    h.compose.mockClear().mockRejectedValueOnce(new Error('unhealthy'));
    const result = await replaceCalendarPassword({ slug: 'personal', password: NEW_PW });
    expect(result).toMatchObject({ success: true, account: { passwordTail: 'cdef' } });
    expect(result.error).toMatch(/calendar service didn’t restart.*Replace the password again/);
    expect(envOf('')).toContain(`BOUNDARY_CALENDAR_PERSONAL_PASSWORD=${NEW_PW}`);
    expect(h.events).toEqual(['reload']);

    h.compose.mockClear();
    const again = await replaceCalendarPassword({ slug: 'personal', password: NEW_PW });
    expect(again.error).toBeUndefined();
    expect(composeCalls()).toEqual(['--profile calendar up -d caldav-mcp', RECREATE]);
  });

  it('names the calendar service when the reload fails because the recreate did', async () => {
    await connect({ assistant: 'read' });
    h.compose.mockRejectedValueOnce(new Error('unhealthy'));
    h.reloadMcp.mockRejectedValueOnce(new Error('did not connect'));
    const result = await replaceCalendarPassword({ slug: 'personal', password: NEW_PW });
    expect(result.success).toBe(false);
    expect(result.account).toMatchObject({ passwordTail: 'cdef' });
    expect(result.error).toMatch(/new password is saved.*calendar service didn’t restart/);
  });

  it('points at Replace password when an agent didn’t get the new one, since Change access recreates nothing', async () => {
    await connect({ assistant: 'read' });
    h.compose.mockClear();
    h.writeHermesEntries.mockRejectedValueOnce(new Error('apply failed'));
    const result = await replaceCalendarPassword({ slug: 'personal', password: NEW_PW });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not every agent has it yet.*Replace the password again/);
    expect(composeCalls()).toEqual([]);
  });

  it('refuses a password Hermes can’t read back', async () => {
    await connect({ assistant: 'read' });
    const result = await replaceCalendarPassword({ slug: 'personal', password: 'pa$$word' });
    expect(result.success).toBe(false);
    expect(envOf('')).toContain(`BOUNDARY_CALENDAR_PERSONAL_PASSWORD=${PW}`);
  });
});

describe('syncMacCalendarTokensAtLaunch', () => {
  it('waits for an access change already running, then syncs', async () => {
    let finishChange!: () => void;
    const change = serial(() => new Promise<void>((resolve) => (finishChange = resolve)));
    const sync = vi.fn(async () => undefined);
    const launched = syncMacCalendarTokensAtLaunch(sync);
    await Promise.resolve();
    expect(sync).not.toHaveBeenCalled();
    finishChange();
    await change;
    await launched;
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('logs a failure by error name only and never rejects', async () => {
    const token = 'a'.repeat(64);
    const sync = vi.fn(async () => {
      throw new TypeError(`bad token ${token}`);
    });
    await expect(syncMacCalendarTokensAtLaunch(sync)).resolves.toBeUndefined();
    expect(persistDebugLog).toHaveBeenCalledWith('calendars', 'mac calendar token sync failed at launch', {
      error: 'TypeError',
    });
    expect(JSON.stringify(vi.mocked(persistDebugLog).mock.calls)).not.toContain(token);
  });
});
