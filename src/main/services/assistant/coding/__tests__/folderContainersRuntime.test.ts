import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FolderContainers, FolderGrant } from '../folderContainerManager';
import { ensureFolderContainerDirs, folderContainerPaths } from '../folderContainers';
import {
  createFolderContainersLifecycle,
  folderContainerDeps,
  folderServersSupported,
  probeFolderContainer,
  type FolderEngine,
  type FolderLifecycleDeps,
} from '../folderContainersRuntime';
import type { OpenCodeClient } from '../openCodeClient';

const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../assistantPaths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../assistantPaths')>()),
  resolveAssistantStackHome: () => home.dir,
}));

const INSTALL = '0123456789ab';
const ID = 'a1b2c3d4e5f6';

function inspected(partial: { id?: string; labels?: Record<string, string>; status?: string; ports?: unknown } = {}) {
  return {
    Id: partial.id ?? 'c1',
    State: { Status: partial.status ?? 'running' },
    Config: {
      Labels: partial.labels ?? {
        'com.boundary.coding-folder': ID,
        'com.boundary.coding-install': INSTALL,
        'com.boundary.coding-revision': 'r1',
      },
      Env: ['PATH=/bin', 'OPENCODE_SERVER_PASSWORD=pw=1'],
      WorkingDir: '/w/site',
    },
    NetworkSettings: { Ports: partial.ports ?? { '4096/tcp': [{ HostIp: '127.0.0.1', HostPort: '50123' }] } },
  };
}

beforeEach(() => {
  home.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-runtime-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(home.dir, { recursive: true, force: true });
});

describe('folderContainerDeps', () => {
  let cli: ReturnType<typeof vi.fn<FolderEngine['cli']>>;
  let compose: ReturnType<typeof vi.fn<FolderEngine['compose']>>;
  let site: string;
  const grant = (): FolderGrant => ({ id: ID, root: site, missing: false, covered: false });
  const deps = () =>
    folderContainerDeps({ engine: { cli, compose }, installId: INSTALL, stackRoot: path.join(home.dir, 'stack'), grants: () => [grant()] });
  /** Answers `ps` and `inspect` with these containers. */
  const engineHas = (...entries: { Id: string }[]) =>
    cli.mockImplementation(async ([command]) => ({
      stdout: command === 'ps' ? entries.map(({ Id }) => `${Id}\n`).join('') : command === 'inspect' ? JSON.stringify(entries) : '',
    }));

  beforeEach(async () => {
    cli = vi.fn<FolderEngine['cli']>().mockResolvedValue({ stdout: '' });
    compose = vi.fn<FolderEngine['compose']>().mockResolvedValue({ stdout: '' });
    site = path.join(home.dir, 'site');
    fs.mkdirSync(site);
    fs.mkdirSync(path.join(home.dir, 'stack', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home.dir, 'stack', 'opencode', 'opencode.local.json'), '{"model":"local/m"}');
    await ensureFolderContainerDirs(folderContainerPaths(home.dir));
  });

  it('lists only containers with this install’s label, and reads what they were started with', async () => {
    engineHas(inspected());
    expect(await deps().list()).toEqual([
      { containerId: 'c1', id: ID, directory: '/w/site', revision: 'r1', exited: false, port: 50123, password: 'pw=1' },
    ]);
    expect(cli.mock.calls[0][0]).toEqual(['ps', '-aq', '--no-trunc', '--filter', `label=com.boundary.coding-install=${INSTALL}`]);
  });

  it.each([
    ['another install', { 'com.boundary.coding-folder': ID, 'com.boundary.coding-install': 'ffffffffffff' }],
    ['no folder', { 'com.boundary.coding-install': INSTALL }],
    ['a folder id of another shape', { 'com.boundary.coding-folder': '../x', 'com.boundary.coding-install': INSTALL }],
    ['no labels', {}],
  ])('leaves out a container labelled with %s, whatever the engine’s filter returned', async (_name, labels) => {
    engineHas(inspected({ labels }));
    expect(await deps().list()).toEqual([]);
  });

  it('sees a container that ended, or has no port, as such', async () => {
    engineHas(inspected({ id: 'a', status: 'exited', ports: {} }), inspected({ id: 'b', status: 'created', ports: { '4096/tcp': null } }));
    expect(await deps().list()).toMatchObject([
      { exited: true, port: null },
      { exited: true, port: null },
    ]);
  });

  it('starts one service, with a new password that no file holds', async () => {
    fs.writeFileSync(path.join(site, '.env'), 'KEY=1');
    const { signal } = new AbortController();
    await deps().start(grant(), signal);
    await deps().start(grant(), signal);
    const [[args, options], [, second]] = compose.mock.calls;
    const file = path.join(folderContainerPaths(home.dir).servicesDir, `${ID}.yml`);
    expect(args).toEqual(['-f', file, '--profile', 'boundary-coding-folder', 'up', '-d', '--no-deps', '--no-build', `coding-folder-${ID}`]);
    expect(options.signal).toBe(signal);
    const password = options.env?.BOUNDARY_FOLDER_PASSWORD ?? '';
    expect(password).toMatch(/^[0-9a-f]{48}$/);
    expect(second.env?.BOUNDARY_FOLDER_PASSWORD).not.toBe(password);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain(password);
    // Its `.env` is hidden, and its sessions have a folder of their own.
    expect(text).toContain(path.join(site, '.env'));
    expect(fs.existsSync(path.join(home.dir, 'stack', 'data', 'opencode-folders', ID))).toBe(true);
  });

  it('labels a container with the revision it later compares with, which a config or .env change moves', async () => {
    const d = deps();
    const before = await d.revision(grant());
    await d.start(grant(), new AbortController().signal);
    expect(fs.readFileSync(path.join(folderContainerPaths(home.dir).servicesDir, `${ID}.yml`), 'utf8')).toContain(before);
    expect(await d.revision(grant())).toBe(before);
    fs.writeFileSync(path.join(home.dir, 'stack', 'opencode', 'opencode.local.json'), '{"model":"local/other"}');
    const after = await d.revision(grant());
    expect(after).not.toBe(before);
    fs.writeFileSync(path.join(site, '.env.local'), 'KEY=1');
    expect(await d.revision(grant())).not.toBe(after);
  });

  it('removes one container by its id, and never prunes', async () => {
    await deps().remove({ ...(await listed()), containerId: 'c1' });
    expect(cli.mock.calls.map(([args]) => args.join(' '))).toEqual(['stop -t 5 c1', 'rm -f -v c1']);
  });

  const listed = async () => ({ containerId: 'c1', id: ID, directory: '', revision: '', exited: false, port: null as number | null, password: '' });

  it('counts a container that is already gone as removed, and one that is not as a failure', async () => {
    let entries = [inspected({ id: 'other' })];
    cli.mockImplementation(async ([command]) => {
      if (command === 'stop' || command === 'rm') throw new Error('no such container');
      return { stdout: command === 'ps' ? entries.map(({ Id }) => Id).join('\n') : JSON.stringify(entries) };
    });
    await expect(deps().remove(await listed())).resolves.toBeUndefined();
    entries = [inspected()];
    await expect(deps().remove(await listed())).rejects.toThrow('no such container');
  });

  it('reads leases, and ignores links and other files', async () => {
    const { leasesDir } = folderContainerPaths(home.dir);
    expect(await deps().leases()).toEqual([]);
    fs.writeFileSync(path.join(leasesDir, ID), 'lease-1');
    fs.writeFileSync(path.join(leasesDir, 'notes.txt'), 'x');
    fs.symlinkSync(site, path.join(leasesDir, 'ffffffffffff'));
    const found = await deps().leases();
    expect(found.map(({ id }) => id)).toEqual([ID]);
    // Touched: the same lease. Deleted and written again: another one.
    fs.utimesSync(path.join(leasesDir, ID), new Date(), new Date(Date.now() + 5_000));
    expect((await deps().leases())[0].file).toBe(found[0].file);
    fs.writeFileSync(path.join(leasesDir, ID), 'lease-2\n');
    expect((await deps().leases())[0].file).toBe('lease-2');
    // Not written yet, or not a lease's value.
    for (const text of ['', '../x', 'x'.repeat(500)]) {
      fs.writeFileSync(path.join(leasesDir, ID), text);
      expect(await deps().leases()).toEqual([]);
    }
  });

  it('deletes the sessions of one folder and nothing else', async () => {
    const sessions = path.join(home.dir, 'stack', 'data', 'opencode-folders');
    for (const name of [ID, 'ffffffffffff', 'keep']) fs.mkdirSync(path.join(sessions, name), { recursive: true });
    expect((await deps().sessionFolders()).sort()).toEqual([ID, 'ffffffffffff'].sort());
    await deps().forgetSessions(ID);
    for (const bad of ['', '..', 'keep', `../${ID}`]) await expect(deps().forgetSessions(bad)).rejects.toThrow();
    expect(fs.readdirSync(sessions).sort()).toEqual(['ffffffffffff', 'keep']);
  });

  it('remembers removed folders, and starts afresh from a damaged file', async () => {
    expect(await deps().readRemoved()).toEqual({});
    await deps().writeRemoved({ [ID]: 5 });
    expect(await deps().readRemoved()).toEqual({ [ID]: 5 });
    fs.writeFileSync(folderContainerPaths(home.dir).removedFile, '{');
    expect(await deps().readRemoved()).toEqual({});
  });
});

describe('probeFolderContainer', () => {
  const container = { port: 5, password: 'pw', directory: '/w/site' };
  /** OpenCode 2.x's bodies, by path; anything else isn't answered. */
  const client = (bodies: Record<string, unknown>) =>
    vi.fn(
      async (): Promise<OpenCodeClient> => ({
        base: '',
        headers: { Authorization: '' },
        fetchFn: fetch,
        getJson: async (url) => bodies[decodeURIComponent(url)] ?? null,
      })
    );
  const roots = '/api/session?parentID=null&order=desc&limit=50';
  const shell = (folder: string) => `/api/shell?location[directory]=${folder}`;
  const idle: Record<string, unknown> = { '/api/session/active': { data: {} }, [roots]: { data: [] }, [shell('/w/site')]: { data: [] } };

  it('signs in with the container’s own port and password', async () => {
    const connect = client(idle);
    expect(await probeFolderContainer(container, connect)).toEqual({ active: false, commands: false });
    expect(connect).toHaveBeenCalledWith({ port: 5, password: 'pw' });
  });

  it('reports a running session', async () => {
    const answer = await probeFolderContainer(container, client({ ...idle, '/api/session/active': { data: { ses_1: { type: 'running' } } } }));
    expect(answer).toEqual({ active: true, commands: false });
  });

  it('finds a command in a folder below the granted one, and not one that ended', async () => {
    const below: Record<string, unknown> = {
      ...idle,
      [roots]: { data: [{ id: 'ses_1', location: { directory: '/w/site/api' } }] },
      [shell('/w/site/api')]: { data: [{ id: 'sh_1', status: 'running' }] },
    };
    expect(await probeFolderContainer(container, client(below))).toMatchObject({ commands: true });
    below[shell('/w/site/api')] = { data: [{ id: 'sh_1', status: 'exited' }] };
    expect(await probeFolderContainer(container, client(below))).toMatchObject({ commands: false });
  });

  it('counts a command list it did not get as a command', async () => {
    expect(await probeFolderContainer(container, client({ ...idle, [shell('/w/site')]: null }))).toMatchObject({ commands: true });
  });

  it('is null for a server that gives no session list, and for a container without a port', async () => {
    expect(await probeFolderContainer(container, client({}))).toBeNull();
    expect(await probeFolderContainer({ ...container, port: null }, client(idle))).toBeNull();
  });
});

describe('folderServersSupported', () => {
  const answer = (stdout: string) => folderServersSupported({ cli: vi.fn(), compose: async () => ({ stdout }) });
  it('needs folder_servers 1 in the health answer', async () => {
    expect(await answer('{"status":"ok","folder_servers":1}')).toBe(true);
    expect(await answer('{"status":"ok"}')).toBe(false);
    expect(await answer('{"folder_servers":2}')).toBe(false);
    expect(await answer('')).toBeNull();
  });
});

describe('with the stack', () => {
  let manager: { [K in keyof FolderContainers]: ReturnType<typeof vi.fn<FolderContainers[K]>> };
  let deps: { [K in keyof FolderLifecycleDeps]: ReturnType<typeof vi.fn<FolderLifecycleDeps[K]>> };
  beforeEach(() => {
    vi.useFakeTimers();
    manager = {
      start: vi.fn<FolderContainers['start']>().mockResolvedValue(undefined),
      stop: vi.fn<FolderContainers['stop']>().mockResolvedValue(undefined),
      changed: vi.fn<FolderContainers['changed']>(),
    };
    deps = {
      stackRoot: vi.fn<FolderLifecycleDeps['stackRoot']>().mockReturnValue('/stack'),
      supported: vi.fn<FolderLifecycleDeps['supported']>().mockResolvedValue(true),
      used: vi.fn<FolderLifecycleDeps['used']>().mockReturnValue(false),
      prepare: vi.fn<FolderLifecycleDeps['prepare']>().mockResolvedValue(undefined),
      create: vi.fn<FolderLifecycleDeps['create']>().mockReturnValue(manager),
      log: vi.fn<FolderLifecycleDeps['log']>(),
    };
  });

  it('does nothing, and makes no files, on a stack without support', async () => {
    deps.supported.mockResolvedValue(false);
    const lifecycle = createFolderContainersLifecycle(deps);
    await lifecycle.start();
    lifecycle.changed();
    await lifecycle.stop();
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.create).not.toHaveBeenCalled();
  });

  it('never asks a stack that isn’t this computer’s managed one', async () => {
    deps.stackRoot.mockReturnValue(null);
    deps.used.mockReturnValue(true);
    const lifecycle = createFolderContainersLifecycle(deps);
    await lifecycle.start();
    await lifecycle.stop();
    expect(deps.supported).not.toHaveBeenCalled();
    expect(deps.create).not.toHaveBeenCalled();
  });

  it('starts once opencode-mcp answers, and gives up after a minute without an answer', async () => {
    deps.supported.mockResolvedValue(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(true);
    const lifecycle = createFolderContainersLifecycle(deps);
    void lifecycle.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(manager.start).toHaveBeenCalledTimes(1);
    lifecycle.changed();
    expect(manager.changed).toHaveBeenCalledTimes(1);
    await lifecycle.stop();
    deps.supported.mockClear();
    void lifecycle.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(deps.supported).toHaveBeenCalledTimes(6);
    expect(manager.start).toHaveBeenCalledTimes(1);
  });

  it('a stop while it waits for an answer means it never starts', async () => {
    deps.supported.mockResolvedValue(null);
    const lifecycle = createFolderContainersLifecycle(deps);
    void lifecycle.start();
    await vi.advanceTimersByTimeAsync(5_000);
    await lifecycle.stop();
    deps.supported.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deps.create).not.toHaveBeenCalled();
  });

  it('a second start of the stack looks again instead of making a second manager', async () => {
    const lifecycle = createFolderContainersLifecycle(deps);
    await lifecycle.start();
    await lifecycle.start();
    expect(deps.create).toHaveBeenCalledTimes(1);
    expect(manager.start).toHaveBeenCalledTimes(2);
  });

  it.each(['stop', 'start'] as const)('removes what an earlier run left at a %s without support', async (step) => {
    deps.used.mockReturnValue(true);
    deps.supported.mockResolvedValue(false);
    await createFolderContainersLifecycle(deps)[step]();
    expect(manager.stop).toHaveBeenCalledTimes(1);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('a stop never fails the stack’s own', async () => {
    const lifecycle = createFolderContainersLifecycle(deps);
    await lifecycle.start();
    manager.stop.mockRejectedValue(new Error('engine down'));
    await expect(lifecycle.stop()).resolves.toBeUndefined();
    expect(deps.log).toHaveBeenCalled();
  });
});
