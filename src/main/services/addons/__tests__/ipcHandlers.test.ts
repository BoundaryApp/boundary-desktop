import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonInstallSnapshot } from '../../../../shared/types/addons';
import { ACTUAL_ENTRY, BITWARDEN_ENTRY, EMAIL_ENTRY, N8N_ENTRY, TWENTY_ENTRY, VIKUNJA_ENTRY } from '../addonCatalog';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import { hostOf, resetRunHostsForTests, runViews } from '../../runs/runHosts';
import { captureIpcHandlers } from '../../__tests__/captureIpcHandlers';
import { THIS_HOST } from '../../../thisHost';

const h = vi.hoisted(() => ({
  files: null as unknown,
  installer: {
    install: vi.fn(async () => undefined),
    undo: vi.fn(async () => undefined),
    restart: vi.fn(async () => undefined),
    turnOff: vi.fn(async () => undefined),
    start: vi.fn(async () => undefined),
    remove: vi.fn(async (_id: string, _opts: unknown) => undefined),
    snapshot: vi.fn(() => null),
    onChange: vi.fn((_cb: (s: unknown) => void) => (): void => undefined),
  },
  root: { root: '/stack' } as { root: string | null; error?: string },
  localStack: { value: false },
  phase: { value: 'ready' as string },
  available: vi.fn(),
  offer: vi.fn(async (_id: string, _ref?: string): Promise<{ id: string; version: string; key?: string; ref?: string; summary?: string[]; notes?: string | null } | null> => null),
  update: vi.fn(async (_id: string, _input: unknown) => undefined),
  failed: [] as Array<{ id: string; ref: string; version?: string }>,
  stackVersion: 'v0.3.25' as string | null,
  installed: vi.fn((_root: string) => [] as string[]),
  broadcast: vi.fn(),
  ps: vi.fn(async (_args: string[], _opts: unknown) => ({ stdout: '', stderr: '' })),
  readFacts: vi.fn(),
  reload: vi.fn(async () => ({ success: true })),
  pending: ['Connect work'] as string[],
  pendingCb: null as null | ((l: string[]) => void),
  apply: vi.fn(async (reload: () => Promise<unknown>) => {
    await reload();
  }),
  exclusive: vi.fn(<T,>(work: () => Promise<T>) => work()),
  runViews: [] as unknown[],
  stopRun: vi.fn((_runId: string): void => undefined),
  clear: vi.fn((_id: string): void => undefined),
  runSnapshot: vi.fn((_id: string): unknown => null),
  retryRun: vi.fn(async (_runId: string) => undefined),
  giveUpRun: vi.fn(async (_runId: string) => undefined),
  /** What registerAddonHandlers did, in order, before clearAllMocks runs. */
  registered: [] as string[],
  open: vi.fn(async (_url: string) => undefined),
  link: vi.fn(async (_deps: unknown) => ({ url: 'http://localhost:3000/verify?loginToken=TOK', signedIn: true }) as { url: string; signedIn: boolean; warning?: string }),
  copy: vi.fn((_deps: unknown) => true),
  plain: vi.fn(async (_script: string, _args: string[], _opts: unknown) => ({ code: 0, stdout: '', stderrTail: [] })),
  debugLog: vi.fn((_area: string, _message: string, _data?: Record<string, unknown>) => undefined),
  email: {
    saveAccount: vi.fn(async (_input: unknown) => ({ ok: true }) as unknown),
    setMailboxes: vi.fn(async (_slug: string, _boxes: string[]) => ({ ok: true }) as unknown),
    removeNewAccount: vi.fn(async (_slug: string) => undefined),
    removeAccount: vi.fn(async (_slug: string) => ({ ok: true }) as unknown),
    listMailboxes: vi.fn(async (_slug: string) => ({ ok: true, mailboxes: [] }) as unknown),
    setSettings: vi.fn(async (_input: unknown) => ({ ok: true }) as unknown),
    overview: vi.fn(() => ({ accounts: [] })),
    refresh: vi.fn(async () => ({ accounts: [] })),
    onChange: vi.fn((_cb: (o: unknown) => void) => (): void => undefined),
  },
  vikunjaConnect: vi.fn(async (_deps: unknown, _input: unknown) => ({ ok: true }) as unknown),
  vikunjaDisconnect: vi.fn(async (_deps: unknown, _slug: string) => undefined),
  actualSetAccess: vi.fn(async (_slug: string, _access: string) => ({ ok: true, mcp: [] }) as unknown),
  accessChanged: vi.fn(async (_addon: string, _slug: string) => undefined),
  twenty: {
    listWorkspaces: vi.fn(() => [{ slug: 'work' }]),
    connect: vi.fn(async (_input: unknown) => ({ ok: true, checks: [] })),
    disconnect: vi.fn(async (_slug: string) => undefined),
    setAccess: vi.fn(async (_slug: string, _access: string) => undefined),
  },
}));

vi.mock('../addonRouter', () => ({
  getAddonInstaller: () => {
    h.registered.push('installers');
    return h.installer;
  },
}));
vi.mock('../addonRuns', () => ({
  getAddonRuns: () => ({
    open: (): void => void h.registered.push('runs open'),
    progress: () => ({ list: () => h.runViews, view: (id: string) => (h.runViews as Array<{ runId: string }>).find((v) => v.runId === id) ?? null, subscribe: () => (): void => undefined }),
    update: h.update,
    stopRun: h.stopRun,
    clear: h.clear,
    snapshot: h.runSnapshot,
    retryRun: h.retryRun,
    giveUpRun: h.giveUpRun,
  }),
}));
vi.mock('../addonLock', () => ({
  runExclusive: (work: () => Promise<unknown>) => h.exclusive(work),
}));
vi.mock('electron', async (importOriginal) => ({
  ...(await importOriginal<typeof import('electron')>()),
  ipcMain: { handle: vi.fn() },
  app: { on: vi.fn(), off: vi.fn() },
  shell: { openExternal: (url: string) => h.open(url) },
  clipboard: { writeText: vi.fn(), readText: vi.fn() },
}));
vi.mock('../twentySignIn', () => ({
  twentyLoginLink: (deps: unknown) => h.link(deps),
  copyOwnerPassword: (deps: unknown) => h.copy(deps),
}));
vi.mock('../../stackHost/activeStack', async () => {
  const { localStackEndpoints, localStackFiles } = await import('../../stackHost/localStackHost');
  const { DEFAULT_ASSISTANT_STACK_PORTS } = await import('../../../../shared/assistantStackConstants');
  return {
    getStackEndpoints: () => localStackEndpoints(() => DEFAULT_ASSISTANT_STACK_PORTS),
    getStackFiles: () => h.files ?? {},
    stackFilesAt: (stackRoot: string) => localStackFiles({ stackRoot, userContentRoot: () => `${stackRoot}/data` }),
  };
});
vi.mock('../stackScripts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stackScripts')>()),
  runPlainOnStack: (script: string, args: string[], opts: unknown) => h.plain(script, args, opts),
}));
vi.mock('../vikunjaInstances', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../vikunjaInstances')>()),
  connectVikunjaInstance: (deps: unknown, input: unknown) => h.vikunjaConnect(deps, input),
  disconnectVikunjaInstance: (deps: unknown, slug: string) => h.vikunjaDisconnect(deps, slug),
}));
vi.mock('../emailRuntime', () => ({ getEmailService: () => h.email }));
vi.mock('../actualRuntime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../actualRuntime')>()),
  getActualService: () => ({ setAccess: h.actualSetAccess }),
}));
vi.mock('../accessChanges', () => ({ instanceAccessChanged: h.accessChanged }));
vi.mock('../twentyService', () => ({ getTwentyService: () => h.twenty }));
vi.mock('../addonCatalog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../addonCatalog')>()),
  availableAddons: (...a: unknown[]) => h.available(...a),
}));
vi.mock('../addonOffers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../addonOffers')>()),
  currentOffer: (...args: [string, string?]) => h.offer(...args),
}));
vi.mock('../addonVersionStore', () => ({ readAddonVersions: () => ({ failed: h.failed }) }));
vi.mock('../../assistant/provisionSovereignStack', () => ({ installedStackVersion: () => h.stackVersion }));
vi.mock('../addonHostFacts', () => ({ readAddonHostFacts: h.readFacts }));
// For the test that runs the real readAddonHostFacts: no engine, disk or port probes.
vi.mock('../../stackHost/capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stackHost/capabilities')>()),
  hasStackCapability: () => true,
}));
vi.mock('../../containerRuntime/resolveContainerRuntime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../containerRuntime/resolveContainerRuntime')>()),
  getContainerRuntime: async () => {
    throw new Error('no engine in tests');
  },
}));
vi.mock('../../resources/HostResourceAttribution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../resources/HostResourceAttribution')>()),
  sampleStackContainersMemoryBytes: async () => 0,
}));
vi.mock('../../userDataVolume', () => ({ userDataVolumeStats: async () => ({ bavail: 0, bsize: 0 }) }));
vi.mock('../../../portInUse', () => ({ portInUse: async () => false }));
vi.mock('../../assistant/AssistantStackService', () => ({
  getAssistantStackAccess: () => ({ compose: h.ps }),
  getLocalStackPaths: () => ({ root: '/stack', dataRoot: '/stack/data' }),
  getAssistantStackLifecycle: () => ({ phase: h.phase.value }),
  reloadHermesForAddons: () => h.reload(),
}));
vi.mock('../pendingRestart', () => ({
  pendingChanges: () => h.pending,
  applyPendingChanges: (r: () => Promise<unknown>) => h.apply(r),
  onPendingChanges: (cb: (l: string[]) => void) => {
    h.pendingCb = cb;
    return (): void => undefined;
  },
}));
vi.mock('../../assistant/resolveAssistantRoot', () => ({
  tryResolveAssistantRoot: () => h.root,
}));
vi.mock('../../assistant/AssistantStackStore', () => ({
  getInstalledAddons: (root: string) => h.installed(root),
}));
vi.mock('../../assistant/localStackMode', () => ({
  isLocalAssistantStackMode: () => h.localStack.value,
}));
vi.mock('../../runningWork', () => ({ runningWork: vi.fn(async () => [{ id: 'turn:1' }]) }));
vi.mock('../../windows', () => ({ broadcast: h.broadcast }));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: h.debugLog }));

const { handler } = captureIpcHandlers();
const call = (channel: string, ...args: unknown[]) => handler(channel)({}, ...args) as Promise<unknown>;

const entry = TWENTY_ENTRY;

/** Port 3000 taken and 5400 MiB used of 8 GiB; Twenty's containers use 2500 MiB of that. */
const facts = {
  engineMiB: 8192,
  usedMiB: 5400,
  hostMiB: 32768,
  diskFreeBytes: 50_000_000_000,
  portInUse: true,
  engineResizable: false,
};
const readFacts = async (_entry: unknown, _deps: unknown, options?: { leftover?: boolean }) =>
  options?.leftover ? { ...facts, usedMiB: 2900, portInUse: false } : { ...facts };
let onChange: (s: unknown) => void;
let onEmailChange: (o: unknown) => void;

/** What the first registerAddonHandlers did, before a test registers again. */
let firstRegistration: string[] = [];

beforeAll(async () => {
  const { registerAddonHandlers } = await import('../ipcHandlers');
  registerAddonHandlers();
  firstRegistration = [...h.registered];
  onChange = h.installer.onChange.mock.calls[0]![0];
  onEmailChange = h.email.onChange.mock.calls[0]![0];
});

beforeEach(() => {
  vi.clearAllMocks();
  h.root = { root: '/stack' };
  h.localStack.value = false;
  h.phase.value = 'ready';
  h.available.mockReturnValue([]);
  h.offer.mockResolvedValue(null);
  h.failed = [];
  h.installed.mockReturnValue([]);
  h.readFacts.mockImplementation(readFacts);
  h.ps.mockResolvedValue({ stdout: '', stderr: '' });
});

describe('run host', () => {
  it('registers the add-on host with the runs registry', async () => {
    h.runViews = [{ runId: 'r1', createdAt: 1 }];
    expect(runViews()).toEqual([{ runId: 'r1', createdAt: 1 }]);
    expect(hostOf('r1')).not.toBeNull();
  });
});

describe('addon handlers', () => {
  it('opens the add-on run journal once the installers have registered their runners', () => {
    expect(firstRegistration).toEqual(['installers', 'runs open']);
  });

  it('leaves the run journal closed when told this is not the primary instance', async () => {
    h.registered.length = 0;
    // Registering again adds a second run host; keep one, as the other tests expect.
    resetRunHostsForTests();
    const { registerAddonHandlers } = await import('../ipcHandlers');
    registerAddonHandlers({ openRuns: false });
    expect(h.registered).not.toContain('runs open');
  });

  it('lists nothing for a stack without add-ons', async () => {
    expect(await call('addons:list')).toEqual([]);
  });

  it('lists nothing when the stack root cannot be resolved', async () => {
    h.root.root = null;
    expect(await call('addons:list')).toEqual([]);
    expect(h.available).not.toHaveBeenCalled();
  });

  it('logs an unresolved root with its error', async () => {
    h.root = { root: null, error: 'docker-compose.yml was not found' };
    await call('addons:list');
    expect(h.debugLog).toHaveBeenCalledWith('addons', 'list: no stack root', expect.objectContaining({
      root: null,
      localStack: false,
      error: 'docker-compose.yml was not found',
    }));
  });

  it('logs the listed and installed ids, and nothing from the facts', async () => {
    h.localStack.value = true;
    h.available.mockReturnValue([entry]);
    h.installed.mockReturnValue(['twenty']);
    await call('addons:list');
    const [, message, data] = h.debugLog.mock.calls.find(([, m]) => m === 'list')!;
    expect(message).toBe('list');
    expect(data).toEqual({ root: '/stack', localStack: true, ms: expect.any(Number), ids: ['twenty'], installed: ['twenty'] });
  });

  describe('updates in the listing', () => {
    const OFFER = { id: 'n8n', version: '2.50.16', key: 'N8N_IMAGE', ref: 'n8nio/n8n:2.50.16', summary: ['Fixes.'], notes: 'https://example.com/notes' };
    const listed = async () =>
      (await call('addons:list')) as Array<{ entry: { id: string }; updatable: boolean; offer: unknown; updateUndone: unknown }>;
    /** What `currentOffer` answers: `offered` with no image named, or the published image that is. */
    const offers = (offered: typeof OFFER | null, ...published: Array<typeof OFFER>) =>
      h.offer.mockImplementation(async (_id, ref) => (ref === undefined ? offered : (published.find((o) => o.ref === ref) ?? null)));
    let root: string;
    const writeEnv = (flag: string) => fs.writeFileSync(path.join(root, '.env'), `N8N_IMAGE=n8nio/n8n:2.50.8\n${flag}\n`);

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-updates-'));
      fs.mkdirSync(path.join(root, 'addons', 'n8n'), { recursive: true });
      fs.mkdirSync(path.join(root, 'scripts'));
      fs.writeFileSync(path.join(root, 'scripts', 'addon.sh'), '');
      fs.writeFileSync(path.join(root, 'addons', 'n8n', 'addon.json'), JSON.stringify({ builtin: { flag: 'AUTOMATION_ENABLED' } }));
      writeEnv('AUTOMATION_ENABLED=1');
      h.root = { root };
      h.available.mockReturnValue([N8N_ENTRY]);
      return () => fs.rmSync(root, { recursive: true, force: true });
    });

    it('puts what is offered on the add-on, without its image, and logs it', async () => {
      h.offer.mockResolvedValue(OFFER);
      const [n8n] = await listed();
      expect(n8n).toMatchObject({ updatable: true, updateUndone: null });
      expect(n8n.offer).toEqual({ version: '2.50.16', summary: ['Fixes.'], notes: 'https://example.com/notes' });
      expect(h.debugLog.mock.calls.filter(([, message]) => message === 'updates offered')).toEqual([
        ['addons', 'updates offered', { offers: ['n8n 2.50.16'] }],
      ]);
    });

    it('names the update that was undone', async () => {
      offers(null, OFFER);
      h.failed = [{ id: 'n8n', ref: 'n8nio/n8n:2.50.12', version: '2.50.12' }, { id: 'n8n', ref: OFFER.ref, version: '2.50.16' }];
      expect((await listed())[0]).toMatchObject({ offer: null, updateUndone: { version: '2.50.16' } });
      expect(h.debugLog.mock.calls.some(([, message]) => message === 'updates offered')).toBe(false);
    });

    it('keeps it with an older version on offer, and drops it once a newer one is', async () => {
      h.failed = [{ id: 'n8n', ref: OFFER.ref, version: '2.50.16' }];
      offers({ ...OFFER, version: '2.50.12', ref: 'n8nio/n8n:2.50.12' }, OFFER);
      expect((await listed())[0]).toMatchObject({ offer: { version: '2.50.12' }, updateUndone: { version: '2.50.16' } });
      offers({ ...OFFER, version: '2.50.17', ref: 'n8nio/n8n:2.50.17' }, OFFER);
      expect((await listed())[0]).toMatchObject({ offer: { version: '2.50.17' }, updateUndone: null });
    });

    it('drops it once that version can’t be tried again: installed, withdrawn, or not for this stack', async () => {
      h.failed = [{ id: 'n8n', ref: OFFER.ref, version: '2.50.16' }];
      offers(null);
      expect((await listed())[0]).toMatchObject({ offer: null, updateUndone: null });
    });

    it('offers nothing for an add-on that is off', async () => {
      writeEnv('AUTOMATION_ENABLED=0');
      h.offer.mockResolvedValue(OFFER);
      h.failed = [{ id: 'n8n', ref: OFFER.ref, version: '2.50.16' }];
      expect((await listed())[0]).toMatchObject({ updatable: true, offer: null, updateUndone: null });
    });

    it('marks add-ons that change only with the stack: ones built from its tree, and all in a local stack', async () => {
      h.available.mockReturnValue([N8N_ENTRY, BITWARDEN_ENTRY]);
      expect((await listed()).map((l) => l.updatable)).toEqual([true, false]);
      h.localStack.value = true;
      h.offer.mockResolvedValue(OFFER);
      expect((await listed())[0]).toMatchObject({ updatable: false, offer: null, updateUndone: null });
    });

    it('still lists the add-on when its offer can’t be read', async () => {
      h.offer.mockRejectedValue(new Error('compose file unreadable'));
      expect((await listed())[0]).toMatchObject({ updatable: true, offer: null, updateUndone: null });
      expect(h.debugLog).toHaveBeenCalledWith('addons', 'offers not read', { id: 'n8n', error: 'compose file unreadable' });
    });
  });

  describe('Bitwarden', () => {
    const writeTree = (root: string, manifest: unknown): void => {
      fs.mkdirSync(path.join(root, 'scripts'));
      fs.mkdirSync(path.join(root, 'addons', 'bitwarden'), { recursive: true });
      fs.writeFileSync(path.join(root, 'scripts', 'addon.sh'), '');
      fs.writeFileSync(path.join(root, 'scripts', 'vault.sh'), '');
      fs.writeFileSync(path.join(root, 'addons', 'bitwarden', 'addon.json'), JSON.stringify(manifest));
      fs.writeFileSync(path.join(root, '.env'), 'BITWARDEN_ENABLED=1\n');
    };

    it('lists Bitwarden as installed while the stack ships it and BITWARDEN_ENABLED is 1', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-bitwarden-'));
      try {
        writeTree(root, { instances: { connect: {}, disconnect: {} } });
        h.root = { root };
        h.available.mockReturnValue([BITWARDEN_ENTRY]);
        const [listing] = (await call('addons:list')) as Array<Record<string, unknown>>;
        expect(listing.installed).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('never lists Bitwarden as installed when the stack’s manifest has no connect and disconnect', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-bitwarden-old-'));
      try {
        writeTree(root, { instances: {} });
        h.root = { root };
        h.available.mockReturnValue([BITWARDEN_ENTRY]);
        const [listing] = (await call('addons:list')) as Array<Record<string, unknown>>;
        expect(listing.installed).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('says n8n’s data is left while it’s off and the folder the overlay binds has files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-n8n-data-'));
    try {
      fs.mkdirSync(path.join(root, 'data/n8n'), { recursive: true });
      h.root = { root };
      h.available.mockReturnValue([N8N_ENTRY]);
      const listed = async () => ((await call('addons:list')) as Array<Record<string, unknown>>)[0];
      expect(await listed()).toMatchObject({ installed: false, dataLeft: false });
      fs.writeFileSync(path.join(root, 'data/n8n/database.sqlite'), 'made up');
      expect(await listed()).toMatchObject({ installed: false, dataLeft: true });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lists each add-on with the version the stack has, not one from the catalog', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-versions-'));
    try {
      fs.mkdirSync(path.join(root, 'addons', 'bitwarden'), { recursive: true });
      fs.writeFileSync(path.join(root, 'addons', 'bitwarden', 'addon.json'), JSON.stringify({ version: '1.2.0' }));
      fs.writeFileSync(path.join(root, '.env'), 'N8N_IMAGE=n8nio/n8n:2.50.8\n');
      h.root = { root };
      h.available.mockReturnValue([N8N_ENTRY, BITWARDEN_ENTRY, TWENTY_ENTRY]);
      const listings = (await call('addons:list')) as Array<{ entry: object; version: string | null }>;
      expect(listings.map((l) => l.version)).toEqual(['2.50.8', '1.2.0', null]);
      for (const { entry: listed } of listings) expect(listed).not.toHaveProperty('version');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('logs a failed listing and still rejects', async () => {
    h.available.mockReturnValue([entry]);
    h.installed.mockImplementation(() => {
      throw new Error('store unreadable');
    });
    await expect(call('addons:list')).rejects.toThrow('store unreadable');
    expect(h.debugLog).toHaveBeenCalledWith('addons', 'list failed', expect.objectContaining({
      root: '/stack',
      error: 'store unreadable',
    }));
  });

  it('lists each available add-on with its installed flag, fit and facts', async () => {
    h.available.mockReturnValue([entry]);
    h.installed.mockReturnValue(['twenty']);
    const [listing] = (await call('addons:list')) as Array<Record<string, unknown>>;
    expect(listing.entry).toEqual(entry);
    expect(listing.installed).toBe(true);
    expect(h.installed).toHaveBeenCalledWith('/stack');
    // Port 3000 is taken, and 2792 MiB free is tight for Twenty.
    expect(listing.fit).toEqual({
      verdict: 'over',
      memory: 'tight',
      disk: 'ok',
      port: 'over',
      freeMiB: 2792,
      suggestedEngineMiB: null,
    });
    expect(listing.facts).toMatchObject({ engineMiB: 8192 });
    expect(listing.canRemoveData).toBe(true);
    expect(listing.leftover).toBe(false);
    expect(listing.stopped).toBe(true);
  });

  it('reads the installed add-ons once per listing, and counts their reservations from that read', async () => {
    // Each scan of the installed add-ons reads the store once. Before, every entry's fit check
    // scanned twice more: for its installed flag and for engine reservations.
    const actual = await vi.importActual<typeof import('../addonHostFacts')>('../addonHostFacts');
    h.readFacts.mockImplementation(actual.readAddonHostFacts);
    h.available.mockReturnValue([TWENTY_ENTRY, ACTUAL_ENTRY, VIKUNJA_ENTRY]);
    h.installed.mockReturnValue(['twenty']);
    const listings = (await call('addons:list')) as Array<{ entry: { id: string }; facts: { reservedMiB?: number } }>;
    expect(h.installed).toHaveBeenCalledTimes(1);
    const actualListing = listings.find((l) => l.entry.id === 'actual')!;
    expect(actualListing.facts.reservedMiB).toBe(TWENTY_ENTRY.reserveMiB);
    // Twenty's own reservation isn't counted against itself.
    expect(listings.find((l) => l.entry.id === 'twenty')!.facts.reservedMiB).toBe(0);
  });

  it('lists an installed add-on with a running server as not stopped', async () => {
    h.available.mockReturnValue([entry]);
    h.installed.mockReturnValue(['twenty']);
    h.ps.mockResolvedValue({
      stdout: JSON.stringify({ Service: 'twenty-server', State: 'running', Health: 'healthy' }),
      stderr: '',
    });
    const [listing] = (await call('addons:list')) as Array<Record<string, unknown>>;
    expect(listing).toMatchObject({ installed: true, stopped: false });
  });

  it("doesn't call an installed add-on stopped until the stack is ready", async () => {
    h.available.mockReturnValue([entry]);
    h.installed.mockReturnValue(['twenty']);
    h.phase.value = 'starting';
    const [listing] = (await call('addons:list')) as Array<Record<string, unknown>>;
    expect(listing.stopped).toBe(false);
    expect(h.ps).not.toHaveBeenCalled();
  });

  it('lists a clean stack with the port in use as not leftover, and the fit over', async () => {
    h.available.mockReturnValue([entry]);
    const [listing] = (await call('addons:list')) as Array<Record<string, any>>;
    expect(listing.leftover).toBe(false);
    expect(listing.fit.port).toBe('over');
    expect(listing.fit.memory).toBe('tight');
    expect(listing.facts.usedMiB).toBe(5400);
  });

  it("lists Twenty's running containers while it isn't installed as leftover, with port and memory freed", async () => {
    h.available.mockReturnValue([entry]);
    h.ps.mockResolvedValue({
      stdout: JSON.stringify({ Service: 'twenty-server', State: 'running', Health: 'unhealthy' }),
      stderr: '',
    });
    const [listing] = (await call('addons:list')) as Array<Record<string, any>>;
    expect(h.ps.mock.calls[0]![0]).toEqual([
      '--profile',
      'crm',
      'ps',
      '--format',
      'json',
      ...TWENTY_ENTRY.services,
    ]);
    expect(listing.installed).toBe(false);
    expect(listing.leftover).toBe(true);
    expect(listing.fit.port).toBe('ok');
    expect(listing.fit.memory).toBe('ok');
    expect(listing.fit.verdict).toBe('ok');
  });

  it('says data removal is unavailable in a local stack', async () => {
    h.available.mockReturnValue([entry]);
    h.localStack.value = true;
    const [listing] = (await call('addons:list')) as Array<Record<string, unknown>>;
    expect(listing.canRemoveData).toBe(false);
  });

  it.each([
    ['addons:install', 'install'],
    ['addons:undo', 'undo'],
    ['addons:restart', 'restart'],
    ['addons:turn-off', 'turnOff'],
    ['addons:start', 'start'],
  ] as const)('%s calls the installer', async (channel, method) => {
    h.available.mockReturnValue([entry]);
    expect(await call(channel, 'twenty')).toEqual({ success: true });
    expect(h.installer[method]).toHaveBeenCalledWith('twenty');
  });

  it('addons:start forgets an update whose restore failed, so a new window doesn’t show it', async () => {
    h.available.mockReturnValue([entry]);
    h.runSnapshot.mockReturnValue({ kind: 'update', error: { step: 'restore' } });
    h.installer.start.mockRejectedValueOnce(new Error('no'));
    await call('addons:start', 'twenty');
    expect(h.clear).not.toHaveBeenCalled();
    await call('addons:start', 'twenty');
    expect(h.clear).toHaveBeenCalledWith('twenty');
    h.clear.mockClear();
    h.runSnapshot.mockReturnValue({ kind: 'install' });
    await call('addons:start', 'twenty');
    expect(h.clear).not.toHaveBeenCalled();
  });

  describe('addons:update', () => {
    const OFFER = { id: 'n8n', version: '2.50.16', key: 'N8N_IMAGE', ref: 'n8nio/n8n:2.50.16' };
    const INPUT = { addon: 'n8n', version: '2.50.16', key: 'N8N_IMAGE', ref: OFFER.ref, stack: 'v0.3.25', from: null as string | null };
    beforeEach(() => h.available.mockReturnValue([entry, N8N_ENTRY, BITWARDEN_ENTRY]));

    it('starts a run for the version main has on offer', async () => {
      h.offer.mockResolvedValue(OFFER);
      expect(await call('addons:update', 'n8n', { ref: 'evil/n8n:9.9.9' })).toEqual({ success: true });
      expect(h.offer.mock.calls).toEqual([['n8n']]);
      expect(h.update.mock.calls).toEqual([['n8n', INPUT]]);
    });

    it('refuses without an offer, and for an add-on built from the stack’s tree', async () => {
      expect(await call('addons:update', 'n8n')).toEqual({ success: false, error: 'There’s no update for n8n now.' });
      expect(await call('addons:update', 'bitwarden')).toMatchObject({ success: false });
      expect(h.update).not.toHaveBeenCalled();
    });

    it('says which version the update replaces', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-update-'));
      fs.writeFileSync(path.join(root, '.env'), 'N8N_IMAGE=n8nio/n8n:2.50.8\n');
      h.root = { root };
      h.offer.mockResolvedValue(OFFER);
      await call('addons:update', 'n8n');
      expect(h.update.mock.calls).toEqual([['n8n', { ...INPUT, from: '2.50.8' }]]);
      fs.rmSync(root, { recursive: true, force: true });
    });

    describe('retry', () => {
      /** What `currentOffer` answers: `offered` with no image named, or the published image that is. */
      const offers = (offered: typeof OFFER | null, ...published: Array<typeof OFFER>) =>
        h.offer.mockImplementation(async (_id, ref) => (ref === undefined ? offered : (published.find((o) => o.ref === ref) ?? null)));

      it('takes the image that failed last, which isn’t offered any more', async () => {
        offers(null, OFFER);
        h.failed = [{ id: 'n8n', ref: 'older' }, { id: 'n8n', ref: OFFER.ref }, { id: 'twenty', ref: 'other' }];
        expect(await call('addons:update', 'n8n', { retry: '2.50.16' })).toEqual({ success: true });
        expect(h.update.mock.calls).toEqual([['n8n', INPUT]]);
      });

      it('takes the offer when the undone update left no failure', async () => {
        offers(OFFER);
        expect(await call('addons:update', 'n8n', { retry: '2.50.16' })).toEqual({ success: true });
        expect(h.update.mock.calls).toEqual([['n8n', INPUT]]);
      });

      it('takes the version asked for, not the newer one that failed or is on offer', async () => {
        const older = { ...OFFER, version: '2.50.12', ref: 'n8nio/n8n:2.50.12' };
        h.failed = [{ id: 'n8n', ref: OFFER.ref }];
        offers(older, OFFER);
        await call('addons:update', 'n8n', { retry: '2.50.12' });
        expect(h.update.mock.lastCall![1]).toMatchObject({ version: '2.50.12', ref: older.ref });
        await call('addons:update', 'n8n', { retry: '2.50.16' });
        expect(h.update.mock.lastCall![1]).toMatchObject({ version: '2.50.16', ref: OFFER.ref });
        h.update.mockClear();
        expect(await call('addons:update', 'n8n', { retry: '9.9.9' })).toMatchObject({ success: false });
        expect(h.update).not.toHaveBeenCalled();
      });

      it('is refused when neither is published', async () => {
        offers(null);
        h.failed = [{ id: 'n8n', ref: OFFER.ref }];
        expect(await call('addons:update', 'n8n', { retry: '2.50.16' })).toMatchObject({ success: false });
        expect(h.update).not.toHaveBeenCalled();
      });
    });
  });

  it('addons:install passes a validated access choice to the installer', async () => {
    h.available.mockReturnValue([entry]);
    expect(await call('addons:install', 'twenty', { access: 'read' })).toEqual({ success: true });
    expect(h.installer.install).toHaveBeenCalledWith('twenty', { access: 'read' });
    h.installer.install.mockClear();
    const refused = await call('addons:install', 'twenty', { access: 'admin' });
    expect(refused).toEqual({ success: false, error: 'Access must be read or write.' });
    expect(h.installer.install).not.toHaveBeenCalled();
  });

  it('addons:install passes make room through only when it is true', async () => {
    h.available.mockReturnValue([entry]);
    await call('addons:install', 'twenty', { access: 'write', makeRoom: true });
    expect(h.installer.install).toHaveBeenLastCalledWith('twenty', { access: 'write', makeRoom: true });
    await call('addons:install', 'twenty', { makeRoom: true });
    expect(h.installer.install).toHaveBeenLastCalledWith('twenty', { makeRoom: true });
    await call('addons:install', 'twenty', { makeRoom: 'yes' });
    expect(h.installer.install).toHaveBeenLastCalledWith('twenty');
  });

  it('addons:install passes a validated remote budget to Actual’s install, and only to Actual', async () => {
    h.available.mockReturnValue([entry, ACTUAL_ENTRY]);
    const remote = {
      server: 'https://budget.example.com',
      sessionToken: 'tok',
      slug: 'home',
      syncId: 'home-1',
      access: 'write',
      replace: false,
    };
    expect(await call('addons:install', 'actual', { remote })).toEqual({ success: true });
    expect(h.installer.install).toHaveBeenCalledWith('actual', { remote });
    h.installer.install.mockClear();
    expect(await call('addons:install', 'actual', { remote: { ...remote, slug: 'Home Budget' } })).toEqual({
      success: false,
      error: 'Use lowercase letters, numbers and dashes for the name.',
    });
    expect(await call('addons:install', 'twenty', { remote })).toEqual({
      success: false,
      error: 'Only Actual connects a budget as it installs.',
    });
    expect(h.installer.install).not.toHaveBeenCalled();
  });

  it('install email passes the account slug to the email installer', async () => {
    h.available.mockReturnValue([entry, EMAIL_ENTRY]);
    expect(await call('addons:install', 'email', { email: { account: 'work' } })).toEqual({ success: true });
    expect(h.installer.install).toHaveBeenCalledWith('email', { email: { account: 'work' } });
    h.installer.install.mockClear();
    expect(await call('addons:install', 'email', { email: { account: 'Work Mail' } })).toEqual({
      success: false,
      error: 'Use lowercase letters, numbers and dashes for the name.',
    });
    expect(h.installer.install).not.toHaveBeenCalled();
  });

  it('email-save-account rejects input that emailAccountInput refuses before any script runs', async () => {
    const bad = { slug: 'work', host: '', port: 993, security: 'tls', user: 'a', address: 'a@example.com', password: 'x' };
    expect(await call('addons:email-save-account', bad)).toEqual({
      success: false,
      error: 'Enter the mail server’s address.',
    });
    expect(h.email.saveAccount).not.toHaveBeenCalled();
    const good = { ...bad, host: 'imap.example.com' };
    expect(await call('addons:email-save-account', good)).toEqual({ success: true, result: { ok: true } });
    expect(h.email.saveAccount).toHaveBeenCalledWith(good);
  });

  it('email-set-mailboxes rejects an empty list', async () => {
    expect(await call('addons:email-set-mailboxes', 'work', [])).toEqual({
      success: false,
      error: 'Pick at least one mailbox.',
    });
    expect(await call('addons:email-set-mailboxes', 'work', ['Inbox', ''])).toMatchObject({ success: false });
    expect(await call('addons:email-set-mailboxes', 'Bad Slug', ['Inbox'])).toMatchObject({ success: false });
    expect(h.email.setMailboxes).not.toHaveBeenCalled();
    expect(await call('addons:email-set-mailboxes', 'work', ['Inbox'])).toEqual({ success: true, result: { ok: true } });
    expect(h.email.setMailboxes).toHaveBeenCalledWith('work', ['Inbox']);
  });

  it('cancels a new account by slug, removes one, and refuses a bad slug', async () => {
    expect(await call('addons:email-cancel-account', 'work')).toEqual({ success: true });
    expect(h.email.removeNewAccount).toHaveBeenCalledWith('work');
    expect(await call('addons:email-remove-account', 'work')).toEqual({ success: true, result: { ok: true } });
    expect(await call('addons:email-cancel-account', 'X y')).toMatchObject({ success: false });
    expect(await call('addons:email-mailboxes', 'X y')).toMatchObject({ success: false });
  });

  it('validates email settings and broadcasts email changes', async () => {
    expect(await call('addons:email-settings', { since: 'soon', attachments: false, drafts: false })).toEqual({
      success: false,
      error: 'Enter the start date as YYYY-MM-DD.',
    });
    expect(h.email.setSettings).not.toHaveBeenCalled();
    const input = { since: '2026-01-01', attachments: false, drafts: true };
    expect(await call('addons:email-settings', input)).toEqual({ success: true, result: { ok: true } });
    onEmailChange({ accounts: [] });
    expect(h.broadcast).toHaveBeenCalledWith('addons:email-changed', { accounts: [] });
  });

  it.each(['addons:install', 'addons:undo', 'addons:restart', 'addons:turn-off', 'addons:start', 'addons:remove'])(
    '%s refuses an id the stack has no add-on for',
    async (channel) => {
      h.available.mockReturnValue([entry]);
      expect(await call(channel, 'calendar-pro')).toEqual({
        success: false,
        error: 'This stack has no add-on called calendar-pro.',
      });
      h.available.mockReturnValue([]);
      expect(await call(channel, 'twenty')).toEqual({
        success: false,
        error: 'This stack has no add-on called twenty.',
      });
      for (const fn of Object.values(h.installer)) {
        if (fn !== h.installer.onChange && fn !== h.installer.snapshot) expect(fn).not.toHaveBeenCalled();
      }
    }
  );

  it('returns a failure as { success: false, error }', async () => {
    h.available.mockReturnValue([entry]);
    h.installer.turnOff.mockRejectedValueOnce(new Error('compose failed'));
    expect(await call('addons:turn-off', 'twenty')).toEqual({
      success: false,
      error: 'compose failed',
    });
  });

  it('passes remove its options, and returns the failure', async () => {
    h.available.mockReturnValue([entry]);
    expect(await call('addons:remove', 'twenty', { deleteImages: true })).toEqual({ success: true });
    expect(h.installer.remove).toHaveBeenCalledWith('twenty', { deleteImages: true });
    h.installer.remove.mockRejectedValueOnce(new Error('local stack'));
    expect(await call('addons:remove', 'twenty', { deleteImages: false })).toEqual({
      success: false,
      error: 'local stack',
    });
  });

  it('drops failAt from install and remove, which only main code may set', async () => {
    h.available.mockReturnValue([entry]);
    h.installer.install.mockClear();
    await call('addons:install', 'twenty', { failAt: 'setup' });
    expect(h.installer.install).toHaveBeenLastCalledWith('twenty');
    await call('addons:install', 'twenty', { access: 'read', makeRoom: true, failAt: 'setup' });
    expect(h.installer.install).toHaveBeenLastCalledWith('twenty', { access: 'read', makeRoom: true });
    await call('addons:remove', 'twenty', { deleteImages: false, failAt: 'delete-data' });
    expect(h.installer.remove).toHaveBeenLastCalledWith('twenty', { deleteImages: false });
  });

  it('refuses remove without a deleteImages choice', async () => {
    h.available.mockReturnValue([entry]);
    expect(await call('addons:remove', 'twenty')).toEqual({
      success: false,
      error: 'Say whether to delete the images.',
    });
    expect(await call('addons:remove', 'twenty', { deleteImages: 'yes' })).toEqual({
      success: false,
      error: 'Say whether to delete the images.',
    });
    expect(h.installer.remove).not.toHaveBeenCalled();
  });

  it('returns the running work', async () => {
    expect(await call('addons:running-work')).toEqual([{ id: 'turn:1' }]);
  });

  it('returns the installer snapshot, or null when nothing has run', async () => {
    expect(await call('addons:snapshot')).toBeNull();
    const snapshot: AddonInstallSnapshot = { id: 'twenty', kind: 'install', steps: [], done: false };
    h.installer.snapshot.mockReturnValueOnce(snapshot as never);
    expect(await call('addons:snapshot')).toEqual(snapshot);
  });

  it('broadcasts each installer snapshot as addons:progress', () => {
    const snapshot: AddonInstallSnapshot = { id: 'twenty', kind: 'install', steps: [], done: false };
    onChange(snapshot);
    expect(h.broadcast).toHaveBeenCalledWith('addons:progress', snapshot);
  });

  it('returns the pending changes', async () => {
    expect(await call('addons:pending')).toEqual(['Connect work']);
  });

  it('applies pending changes by reloading Hermes, or returns the failure', async () => {
    expect(await call('addons:apply-pending')).toEqual({ success: true });
    expect(h.exclusive).toHaveBeenCalledTimes(1);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.reload).toHaveBeenCalled();
    h.apply.mockRejectedValueOnce(new Error('bootstrap exited 1'));
    expect(await call('addons:apply-pending')).toEqual({ success: false, error: 'bootstrap exited 1' });
  });

  it('applies pending changes only while no other add-on work runs', async () => {
    h.exclusive.mockRejectedValueOnce(new Error('An add-on install is already running.'));
    expect(await call('addons:apply-pending')).toEqual({
      success: false,
      error: 'An add-on install is already running.',
    });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('lists the Twenty workspaces', async () => {
    expect(await call('addons:twenty-workspaces')).toEqual([{ slug: 'work' }]);
  });

  it('connects a hosted workspace and returns the result', async () => {
    const input = { slug: 'work', url: 'https://crm.example.com', keyRw: 'a', keyRo: '', access: 'write', replace: false };
    expect(await call('addons:twenty-connect', input)).toEqual({ success: true, result: { ok: true, checks: [] } });
    expect(h.twenty.connect).toHaveBeenCalledWith(input);
  });

  it.each([
    ['a bad slug', { slug: 'Work!', url: 'https://x', keyRw: 'a', keyRo: '', access: 'write', replace: false }],
    ['a slug the store refuses', { slug: '2024-crm', url: 'https://x', keyRw: 'a', keyRo: '', access: 'write', replace: false }],
    ['a bad access', { slug: 'work', url: 'https://x', keyRw: 'a', keyRo: '', access: 'admin', replace: false }],
    ['a missing key field', { slug: 'work', url: 'https://x', keyRw: 'a', access: 'write', replace: false }],
    ['no input', undefined],
  ])('refuses a connect with %s', async (_name, input) => {
    expect(await call('addons:twenty-connect', input)).toEqual({
      success: false,
      error: 'The workspace details are incomplete.',
    });
    expect(h.twenty.connect).not.toHaveBeenCalled();
  });

  it('refuses to connect a workspace called main, which is this Mac’s', async () => {
    const input = { slug: 'main', url: 'https://x', keyRw: 'a', keyRo: '', access: 'write', replace: true };
    expect(await call('addons:twenty-connect', input)).toEqual({
      success: false,
      error: `crm-main is ${THIS_HOST}’s Twenty. Pick another name.`,
    });
    expect(h.twenty.connect).not.toHaveBeenCalled();
  });

  it('disconnects a workspace and sets its access', async () => {
    expect(await call('addons:twenty-disconnect', 'work')).toEqual({ success: true });
    expect(h.twenty.disconnect).toHaveBeenCalledWith('work');
    expect(await call('addons:twenty-access', 'work', 'read')).toEqual({ success: true });
    expect(h.twenty.setAccess).toHaveBeenCalledWith('work', 'read');
  });

  it('refuses a bad slug or access before the service sees it', async () => {
    expect(await call('addons:twenty-disconnect', '../x')).toEqual({
      success: false,
      error: 'crm-../x is not a workspace name.',
    });
    expect(await call('addons:twenty-access', 'work', 'admin')).toEqual({
      success: false,
      error: 'Access must be read or write.',
    });
    expect(h.twenty.disconnect).not.toHaveBeenCalled();
    expect(h.twenty.setAccess).not.toHaveBeenCalled();
  });

  it('readies a shared budget again after Actual’s access changes, and not after a refused change', async () => {
    await expect(call('addons:actual-access', 'home', 'read')).resolves.toEqual({ success: true, result: { ok: true, mcp: [] } });
    expect(h.actualSetAccess).toHaveBeenCalledWith('home', 'read');
    expect(h.accessChanged).toHaveBeenCalledWith('actual', 'home');
    h.accessChanged.mockClear();
    h.actualSetAccess.mockResolvedValueOnce({ ok: false, error: 'command_failed', message: 'budget.sh access failed' });
    await call('addons:actual-access', 'home', 'write');
    expect(h.accessChanged).not.toHaveBeenCalled();
  });

  it('opens Twenty at the login link without returning it, on the port the stack .env sets', async () => {
    h.files = createFakeStackFiles({ 'stack:.env': 'TWENTY_PORT=3456\n' });
    const result = await call('addons:twenty-open');
    h.files = null;
    expect(result).toEqual({ success: true });
    expect(h.link).toHaveBeenCalledWith({ runCrm: expect.any(Function), port: 3456, endpoints: expect.anything(), files: expect.anything() });
    expect(h.open).toHaveBeenCalledWith('http://localhost:3000/verify?loginToken=TOK');
    expect(JSON.stringify(result)).not.toContain('TOK');
  });

  it('asks the stack for the link with crm.sh on the active stack host', async () => {
    await call('addons:twenty-open');
    const { runCrm } = h.link.mock.calls.at(-1)![0] as { runCrm: (a: string[], o: { timeoutMs: number }) => Promise<unknown> };
    await runCrm(['login-link', '--slug', 'main'], { timeoutMs: 60_000 });
    expect(h.plain).toHaveBeenCalledWith('crm.sh', ['login-link', '--slug', 'main'], { timeoutMs: 60_000 });
  });

  it('passes the sign-in warning on', async () => {
    h.link.mockResolvedValueOnce({ url: 'http://localhost:3000/', signedIn: false, warning: 'W' });
    expect(await call('addons:twenty-open')).toEqual({ success: true, warning: 'W' });
  });

  it('logs whether the open signed in and why not, without the link, token or password', async () => {
    h.debugLog.mockClear();
    await call('addons:twenty-open');
    h.link.mockResolvedValueOnce({ url: 'http://localhost:3000/', signedIn: false, warning: 'W', reason: 'failed' } as never);
    await call('addons:twenty-open');
    h.open.mockRejectedValueOnce(new Error('Failed to open http://localhost:3000/verify?loginToken=TOK'));
    await call('addons:twenty-open');
    expect(h.debugLog.mock.calls).toEqual([
      ['addons', 'twenty open', { signedIn: true, warning: null, opened: true }],
      ['addons', 'twenty open', { signedIn: false, warning: 'failed', opened: true }],
      ['addons', 'twenty open', { signedIn: true, warning: null, opened: false }],
    ]);
    const logged = JSON.stringify(h.debugLog.mock.calls);
    expect(logged).not.toContain('TOK');
    expect(logged).not.toContain('localhost');
    expect(logged).not.toContain('verify');
  });

  it('answers a failed open with a fixed message that has no link or Electron text, and logs nothing', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.open.mockRejectedValueOnce(new Error('Failed to open http://localhost:3000/verify?loginToken=TOK'));
    const result = await call('addons:twenty-open');
    expect(result).toEqual({ success: false, error: 'Couldn’t open Twenty.' });
    expect(JSON.stringify(result)).not.toContain('TOK');
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    log.mockRestore();
    warn.mockRestore();
  });

  it('refuses to open a link that is not http or https', async () => {
    h.link.mockResolvedValueOnce({ url: 'file:///etc/passwd', signedIn: false });
    expect(await call('addons:twenty-open')).toEqual({ success: false, error: 'Couldn’t open Twenty.' });
    expect(h.open).not.toHaveBeenCalled();
  });

  it('copies the owner password, and says so when the stack has none', async () => {
    expect(await call('addons:twenty-copy-password')).toEqual({ success: true });
    expect(h.copy).toHaveBeenCalledWith(expect.objectContaining({ root: '/stack' }));
    h.copy.mockReturnValueOnce(false);
    expect(await call('addons:twenty-copy-password')).toEqual({
      success: false,
      error: 'This stack has no saved Twenty owner login.',
    });
  });

  it('gives no Todo lists account and refuses to copy when the stack has no login', async () => {
    expect(await call('addons:vikunja-account')).toBeNull();
    expect(await call('addons:vikunja-copy-password')).toEqual({
      success: false,
      error: 'This stack has no saved Todo lists login. Turn Todo lists on first.',
    });
  });

  it('refuses to copy a LightRAG password when the stack has none', async () => {
    expect(await call('addons:lightrag-copy-password')).toEqual({
      success: false,
      error: 'This stack has no LightRAG WebUI password. Update the agent stack, then try again.',
    });
  });

  describe('Todo lists list stores', () => {
    const good = { slug: 'team', url: ' https://todos.example.com ', access: 'write', tokenRo: '', tokenRw: 't', replace: false };

    it('validates a connect before the service sees it, and passes the result through', async () => {
      h.vikunjaConnect.mockClear();
      for (const bad of [null, { ...good, slug: 'main' }, { ...good, url: 'https://u:p@x' }, { ...good, tokenRw: '' }, { ...good, access: 'all' }]) {
        expect(await call('addons:vikunja-connect', bad)).toMatchObject({ success: false });
      }
      expect(h.vikunjaConnect).not.toHaveBeenCalled();
      h.vikunjaConnect.mockResolvedValueOnce({ ok: false, reason: 'exists', message: 'A list store with that name is already connected.', saved: false });
      expect(await call('addons:vikunja-connect', good)).toEqual({
        success: true,
        result: { ok: false, reason: 'exists', message: 'A list store with that name is already connected.', saved: false },
      });
      expect(h.vikunjaConnect).toHaveBeenCalledWith(expect.anything(), { ...good, url: 'https://todos.example.com' });
    });

    it('disconnects a list store, and refuses main or a bad slug', async () => {
      h.vikunjaDisconnect.mockClear();
      expect(await call('addons:vikunja-disconnect', 'team')).toEqual({ success: true });
      expect(h.vikunjaDisconnect).toHaveBeenCalledWith(expect.anything(), 'team');
      expect(await call('addons:vikunja-disconnect', 'main')).toMatchObject({ success: false });
      expect(await call('addons:vikunja-disconnect', '../x')).toMatchObject({ success: false });
      expect(h.vikunjaDisconnect).toHaveBeenCalledTimes(1);
    });

    it('lists a remote-only Todo lists as not installed, remote only and not stopped', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vikunja-listing-'));
      try {
        fs.mkdirSync(path.join(root, 'scripts'));
        fs.writeFileSync(path.join(root, 'scripts', 'addon.sh'), '');
        fs.mkdirSync(path.join(root, 'addons', 'vikunja'), { recursive: true });
        fs.writeFileSync(path.join(root, 'addons', 'vikunja', 'addon.json'), JSON.stringify({ hooks: { prepare: {} }, instances: {} }));
        fs.mkdirSync(path.join(root, 'data', 'addons', 'vikunja', 'instances'), { recursive: true });
        fs.writeFileSync(path.join(root, 'data', 'addons', 'vikunja', 'instances', 'team.json'), JSON.stringify({ url: 'https://todos.example.com' }));
        fs.writeFileSync(path.join(root, '.env'), 'VIKUNJA_MCP_ENABLED=1\nVIKUNJA_LOCAL_ENABLED=0\n');
        h.root = { root };
        h.available.mockResolvedValueOnce([VIKUNJA_ENTRY]);
        h.readFacts.mockImplementation(readFacts);
        const [listing] = (await call('addons:list')) as Array<Record<string, unknown>>;
        expect(listing).toMatchObject({ installed: false, remoteOnly: true, listStores: true, stopped: false });
      } finally {
        h.root = { root: '/stack' };
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('sends the renderer each list store’s host and never its URL or path', async () => {
      h.files = createFakeStackFiles({
        'stack:addons/vikunja/addon.json': JSON.stringify({ instances: {}, mcp: { instances: { name: 'lists-{slug}' } } }),
        'stack:.env': 'VIKUNJA_LOCAL_ENABLED=1\n',
        'userContent:addons/vikunja/instances/main.json': JSON.stringify({ local: true, url: 'http://vikunja:3456/api/v2/mcp' }),
        'userContent:addons/vikunja/instances/team.json': JSON.stringify({
          url: 'https://todos.example.com:8443/team/a-private-path/api/v2/mcp',
          access: 'read',
        }),
      });
      try {
        const reply = (await call('addons:vikunja-instances')) as Array<Record<string, unknown>>;
        expect(reply.find((s) => s.slug === 'team')).toEqual({ slug: 'team', local: false, host: 'todos.example.com:8443', access: 'read', entry: 'lists-team' });
        const text = JSON.stringify(reply);
        expect(text).not.toContain('a-private-path');
        expect(text).not.toContain('"url"');
        expect(text).not.toContain('https://');
        expect(reply.find((s) => s.slug === 'main')).toMatchObject({ local: true, host: '' });
      } finally {
        h.files = null;
      }
    });

    it('names a list store todos-<slug> when the manifest doesn’t name its agent entry', async () => {
      h.files = createFakeStackFiles({
        'stack:addons/vikunja/addon.json': JSON.stringify({ instances: {} }),
        'userContent:addons/vikunja/instances/main.json': JSON.stringify({ local: true, url: 'http://vikunja:3456/api/v2/mcp' }),
      });
      try {
        const reply = (await call('addons:vikunja-instances')) as Array<Record<string, unknown>>;
        expect(reply).toEqual([expect.objectContaining({ slug: 'main', entry: 'todos-main' })]);
      } finally {
        h.files = null;
      }
    });

    it('gives the connect sheet the agent entry name pattern, todos-{slug} when the manifest names none', async () => {
      h.files = createFakeStackFiles({
        'stack:addons/vikunja/addon.json': JSON.stringify({ instances: {}, mcp: { instances: { name: 'lists-{slug}' } } }),
      });
      try {
        expect(await call('addons:vikunja-entry-name')).toBe('lists-{slug}');
        h.files = createFakeStackFiles({ 'stack:addons/vikunja/addon.json': JSON.stringify({ instances: {} }) });
        expect(await call('addons:vikunja-entry-name')).toBe('todos-{slug}');
      } finally {
        h.files = null;
      }
    });

    it('refuses to open a list store name that isn’t one', async () => {
      h.open.mockClear();
      expect(await call('addons:vikunja-open', '../etc')).toMatchObject({ success: false });
      expect(h.open).not.toHaveBeenCalled();
    });
  });

  it('broadcasts each change to the pending list as addons:pending-changed', () => {
    h.pendingCb!(['Turn off Twenty']);
    expect(h.broadcast).toHaveBeenCalledWith('addons:pending-changed', ['Turn off Twenty']);
  });
});
