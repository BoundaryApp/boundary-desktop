import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CircleSnapshot } from '../../shared/types';
import type { SharedFolderSummary } from '../../shared/sharedFolders';
import type { LocalSharedFolder } from '../circlesStore';
import type { FolderDeviceIntro } from '../folderOps';
import type { CircleRecordChange, FolderReply, FolderRequest } from '../networkMessages';
import { FOLDER_JOINS_APP, FOLDER_OFFERS_APP, SharedFolderManager, type SharedFolderDeps } from '../sharedFolderManager';
import { THIS_HOST } from '../thisHost';

const hex = (char: string, length = 64) => char.repeat(length);
const HOME = '/Users/jordan';
const ME = hex('1');
const SAM = hex('2');
const PRIYA = hex('3');
const STUDIO = hex('5');
const FOLDER = hex('a');

const intro = (identity: string, writer: string): FolderDeviceIntro => ({
  identity,
  name: 'Sam',
  device: identity,
  writer,
  blobs: hex('9'),
  signature: hex('8', 128),
});

function summary(over: Partial<SharedFolderSummary> = {}): SharedFolderSummary {
  return {
    defaultRole: 'editor',
    people: [{ identity: ME, name: 'Jordan', role: 'manager' }],
    writers: [{ identity: ME, writer: hex('b') }],
    role: 'manager',
    writable: true,
    files: 0,
    bytes: 0,
    mirror: null,
    conflicts: [],
    unconfirmed: 0,
    indexers: 1,
    ...over,
  };
}

function setup(opts: { members?: string[]; summary?: SharedFolderSummary; git?: string[]; refused?: string[]; dirs?: string[]; kept?: string[] } = {}) {
  const requests: FolderRequest[] = [];
  const records = new Map<string, { identity: string | null; key: string; value: unknown }[]>();
  const saved: LocalSharedFolder[] = [];
  const forgotten: string[] = [];
  const trashed: string[] = [];
  const copied: Array<[string, string]> = [];
  const deleted: Array<[string, string, string]> = [];
  const logs: string[] = [];
  const logged: Array<{ message: string; data: unknown }> = [];
  const circles: CircleSnapshot[] = [
    {
      key: STUDIO,
      name: 'Studio',
      members: (opts.members ?? [ME, SAM, PRIYA]).map((identity) => ({ identity, name: identity.slice(0, 1) })),
    } as unknown as CircleSnapshot,
  ];
  const deps: SharedFolderDeps = {
    request: async (body): Promise<FolderReply> => {
      requests.push(body);
      if (body.op === 'folder-create') return { folder: { key: FOLDER, encryptionKey: hex('e'), namespace: 'ns' } };
      if (body.op === 'folder-intro') return { intro: intro(ME, hex('c')) };
      if (body.op === 'folder-summary') return { summary: opts.summary ?? summary() };
      return {};
    },
    circles: () => circles,
    keptCircles: () => opts.kept ?? [STUDIO],
    identity: () => ME,
    setRecord: async (circle, app, record, value, keep) => {
      const list = records.get(`${circle}/${app}`) ?? [];
      records.set(`${circle}/${app}`, [...list.filter((r) => r.key !== record), { identity: ME, key: record, value: keep ? { kept: true, ...(value as object) } : value }]);
    },
    deleteRecord: async (circle, app, record) => void deleted.push([circle, app, record]),
    listRecords: async (circle, app) => records.get(`${circle}/${app}`) ?? [],
    load: async () => saved,
    save: async (folder) => void saved.push(folder),
    forget: (key) => void forgotten.push(key),
    refuse: (p) => ((opts.refused ?? []).includes(p) ? 'System and Library folders can’t be shared.' : null),
    isGitRepo: (p) => (opts.git ?? []).includes(p),
    isDirectory: (p) => (opts.dirs ?? ['/Users/jordan/Projects/spring-list']).includes(p),
    copy: async (from, to) => void copied.push([from, to]),
    moveToTrash: async (p) => void trashed.push(p),
    scan: async () => ({ files: 12, bytes: 3400, unshared: [], unsharedCount: 0, partial: false }),
    home: HOME,
    log: (message, data) => {
      logs.push(message);
      logged.push({ message, data });
    },
    now: () => Date.UTC(2026, 10, 9),
  };
  const manager = new SharedFolderManager(deps);
  const offer = (value: unknown, identity: string | null = SAM, key = FOLDER) =>
    records.set(`${STUDIO}/${FOLDER_OFFERS_APP}`, [{ identity, key, value }]);
  return { manager, requests, records, saved, forgotten, trashed, copied, deleted, logs, logged, offer, circles };
}

const goodOffer = { name: 'Cover art', key: FOLDER, encryptionKey: hex('e') };
const join = (identity: string, value: unknown, deleted = false): CircleRecordChange =>
  ({ circleKey: STUDIO, app: FOLDER_JOINS_APP, scope: 'member', identity, key: FOLDER, value, confirmed: true, deleted }) as CircleRecordChange;
const ops = (requests: FolderRequest[]) => requests.map((r) => r.op);

describe('checking a folder before sharing', () => {
  it('offers a copy for a folder in a sync tool, before any other check', () => {
    const { manager } = setup({ refused: [`${HOME}/Library/Mobile Documents/com~apple~CloudDocs/Manuscripts`] });
    expect(manager.checkFolder(`${HOME}/Library/Mobile Documents/com~apple~CloudDocs/Manuscripts`)).toMatchObject({ kind: 'sync-tool', tool: 'iCloud Drive' });
    expect(manager.checkFolder(`${HOME}/Library/CloudStorage/GoogleDrive-me@example.com/x`)).toMatchObject({ tool: 'Google Drive' });
    expect(manager.checkFolder(`${HOME}/Dropbox/notes`)).toMatchObject({ tool: 'Dropbox' });
  });

  it('refuses what the coding-folder rules refuse, and git repositories', () => {
    const { manager } = setup({ refused: ['/Applications'], git: [`${HOME}/Code/press-site`] });
    expect(manager.checkFolder('/Applications')).toMatchObject({ kind: 'refused' });
    expect(manager.checkFolder(`${HOME}/Code/press-site`)).toMatchObject({ kind: 'git' });
    expect(manager.checkFolder(`${HOME}/Projects/spring-list`)).toBeNull();
  });
});

describe('sharing', () => {
  it('shares a folder where it is, mirrors it and offers it as a kept record', async () => {
    const t = setup();
    const done = await t.manager.share(STUDIO, { name: 'spring-list', source: `${HOME}/Projects/spring-list`, role: 'editor' });
    expect(done).toEqual({ key: FOLDER, root: `${HOME}/Projects/spring-list` });
    expect(t.requests).toEqual([
      { op: 'folder-create', name: 'spring-list', role: 'editor' },
      { op: 'folder-mirror', key: FOLDER, root: `${HOME}/Projects/spring-list` },
    ]);
    expect(t.saved[0]).toMatchObject({ circle: STUDIO, name: 'spring-list', root: `${HOME}/Projects/spring-list` });
    expect(t.records.get(`${STUDIO}/${FOLDER_OFFERS_APP}`)).toEqual([{ identity: ME, key: FOLDER, value: { kept: true, ...goodOffer, name: 'spring-list', role: 'editor', files: 12, bytes: 3400 } }]);
  });

  it('makes the chosen members managers, skipping this user and people outside the Circle', async () => {
    const t = setup();
    await t.manager.share(STUDIO, {
      name: 'spring-list',
      source: `${HOME}/Projects/spring-list`,
      role: 'editor',
      managers: [
        { identity: SAM, name: 'Sam' },
        { identity: ME, name: 'Jordan' },
        { identity: hex('7'), name: 'Stranger' },
      ],
    });
    expect(t.requests.filter((r) => r.op === 'folder-set-role')).toEqual([
      { op: 'folder-set-role', key: FOLDER, identity: SAM, role: 'manager', name: 'Sam' },
    ]);
    await expect(t.manager.history(hex('6'))).rejects.toThrow(`isn’t on ${THIS_HOST}`);
  });

  it('starts an empty folder in ~/Circles/<Circle>/, with names made safe as folder names', async () => {
    const t = setup();
    const done = await t.manager.share(STUDIO, { name: 'Spring / Summer: list', source: null, role: 'reader' });
    expect(done.root).toBe(path.join(HOME, 'Circles', 'Studio', 'Spring   Summer  list'));
    expect(t.manager.circleRoot('Mom/Dad: Home')).toBe(path.join(HOME, 'Circles', 'Mom Dad  Home'));
    expect(t.records.get(`${STUDIO}/${FOLDER_OFFERS_APP}`)?.[0].value).toMatchObject({ role: 'reader', files: 0, bytes: 0 });
  });

  it('refuses a missing folder, a git repository, and a sync-tool folder unless it shares a copy', async () => {
    const icloud = `${HOME}/Library/Mobile Documents/com~apple~CloudDocs/Manuscripts`;
    const t = setup({ git: [`${HOME}/Code/press-site`], dirs: [`${HOME}/Code/press-site`, icloud] });
    await expect(t.manager.share(STUDIO, { name: 'x', source: `${HOME}/nowhere`, role: 'editor' })).rejects.toThrow('doesn’t exist');
    await expect(t.manager.share(STUDIO, { name: 'x', source: `${HOME}/Code/press-site`, role: 'editor' })).rejects.toThrow('git repository');
    await expect(t.manager.share(STUDIO, { name: 'Manuscripts', source: icloud, role: 'editor' })).rejects.toThrow('iCloud Drive');
    const done = await t.manager.share(STUDIO, { name: 'Manuscripts', source: icloud, copy: true, role: 'editor' });
    expect(t.copied).toEqual([[icloud, path.join(HOME, 'Circles', 'Studio', 'Manuscripts')]]);
    expect(done.root).toBe(path.join(HOME, 'Circles', 'Studio', 'Manuscripts'));
  });
});

describe('adding an offered folder', () => {
  it('opens it, mirrors it where asked, and asks its managers to let this device write', async () => {
    const t = setup();
    t.offer(goodOffer);
    await t.manager.add(STUDIO, FOLDER, `${HOME}/Circles/Studio/Cover art`);
    expect(ops(t.requests)).toEqual(['folder-open', 'folder-mirror', 'folder-intro']);
    expect(t.requests[0]).toMatchObject({ folder: { key: FOLDER, encryptionKey: hex('e') } });
    expect(t.records.get(`${STUDIO}/${FOLDER_JOINS_APP}`)).toEqual([{ identity: ME, key: FOLDER, value: intro(ME, hex('c')) }]);
    await expect(t.manager.add(STUDIO, FOLDER, '/tmp/again')).rejects.toThrow(`already on ${THIS_HOST}`);
  });

  it('refuses an offer that is malformed or names another folder', async () => {
    for (const value of [{ ...goodOffer, key: hex('f') }, { ...goodOffer, encryptionKey: 'short' }, { ...goodOffer, name: '' }, 'nope']) {
      const t = setup();
      t.offer(value);
      await expect(t.manager.add(STUDIO, FOLDER, '/tmp/x')).rejects.toThrow('isn’t shared');
    }
  });

  it('lists offers with what this Mac has, skipping bad ones', async () => {
    const t = setup();
    t.offer(goodOffer);
    expect(await t.manager.list(STUDIO)).toEqual([{ circle: STUDIO, key: FOLDER, name: 'Cover art', by: SAM, offered: null, local: null }]);
    expect(t.manager.rootOf(FOLDER)).toBeNull();
    await t.manager.add(STUDIO, FOLDER, '/tmp/cover');
    const [listed] = await t.manager.list(STUDIO);
    expect(listed.local).toEqual({ root: '/tmp/cover', summary: summary() });
    expect(t.manager.rootOf(FOLDER)).toBe('/tmp/cover');
    t.offer(goodOffer, null);
    expect(await t.manager.list(STUDIO)).toEqual([]);
  });

  it('shows the facts an offer carries only when they all make sense', async () => {
    const t = setup();
    t.offer({ ...goodOffer, role: 'reader', files: 3, bytes: 900 });
    expect((await t.manager.list(STUDIO))[0].offered).toEqual({ role: 'reader', files: 3, bytes: 900 });
    for (const bad of [{ role: 'manager', files: 3, bytes: 9 }, { role: 'editor', files: -1, bytes: 9 }, { role: 'editor', files: 3 }, { role: 'editor', files: 1.5, bytes: 9 }]) {
      t.offer({ ...goodOffer, ...bad });
      expect((await t.manager.list(STUDIO))[0].offered).toBeNull();
    }
  });
});

describe('leaving the Circle', () => {
  it('stops syncing, keeps the files and remembers the folder as no longer shared', async () => {
    const t = setup();
    t.offer(goodOffer);
    await t.manager.add(STUDIO, FOLDER, '/tmp/cover');
    t.requests.length = 0;
    await t.manager.onCircleRemoved(STUDIO);
    expect(ops(t.requests)).toEqual(['folder-unmirror', 'folder-close']);
    expect(t.trashed).toEqual([]);
    expect(t.forgotten).toEqual([]);
    expect(t.saved.at(-1)).toMatchObject({ circleName: 'Studio', root: '/tmp/cover', ended: Date.UTC(2026, 10, 9) });
    expect(t.manager.localKeys()).toEqual([]);
    expect(await t.manager.onMac()).toEqual([
      expect.objectContaining({ key: FOLDER, circleName: 'Studio', name: 'Cover art', root: '/tmp/cover', role: null, ended: Date.UTC(2026, 10, 9) }),
    ]);
  });

  it('doesn’t reopen an ended folder at start, and removing it forgets the record', async () => {
    const t = setup();
    t.saved.push({ circle: STUDIO, circleName: 'Studio', name: 'A', secrets: { key: hex('a'), encryptionKey: hex('e'), namespace: 'a' }, root: '/tmp/a', ended: 5 });
    await t.manager.start();
    expect(t.requests).toEqual([]);
    expect((await t.manager.onMac()).map((f) => f.ended)).toEqual([5]);
    await t.manager.remove(hex('a'), { trash: false });
    expect(t.forgotten).toEqual([hex('a')]);
    expect(t.trashed).toEqual([]);
    expect(await t.manager.onMac()).toEqual([]);
  });
});

describe('a folder whose Circle this Mac no longer keeps (BD-1043)', () => {
  const stale = (): LocalSharedFolder => ({ circle: STUDIO, circleName: 'Studio', name: 'A', secrets: { key: hex('a'), encryptionKey: hex('e'), namespace: 'a' }, root: '/tmp/a' });

  it('ends at start instead of mirroring again, keeping the files', async () => {
    const t = setup({ kept: [] });
    t.saved.push(stale());
    await t.manager.start();
    // Nothing opens or mirrors it; only what an earlier mirror knew is dropped.
    expect(t.requests).toEqual([{ op: 'folder-unmirror', key: hex('a'), forget: true }]);
    expect(t.saved.at(-1)).toMatchObject({ root: '/tmp/a', ended: Date.UTC(2026, 10, 9) });
    expect(t.manager.localKeys()).toEqual([]);
    expect((await t.manager.onMac()).map((f) => f.ended)).toEqual([Date.UTC(2026, 10, 9)]);
    expect(t.trashed).toEqual([]);
  });

  it('still opens when the Circle is stored but not in the snapshot', async () => {
    const t = setup({ kept: [STUDIO] });
    t.circles.length = 0;
    t.saved.push(stale());
    await t.manager.start();
    expect(ops(t.requests)).toEqual(['folder-open', 'folder-mirror']);
    expect(t.manager.localKeys()).toEqual([hex('a')]);
  });
});

describe('folders on this Mac', () => {
  it('lists each with its Circle, role, people and managers by name', async () => {
    const t = setup({
      summary: summary({
        role: 'editor',
        people: [
          { identity: SAM, name: 'Sam', role: 'manager' },
          { identity: ME, name: 'Jordan', role: 'editor' },
        ],
      }),
    });
    t.offer(goodOffer);
    await t.manager.add(STUDIO, FOLDER, '/tmp/cover');
    expect(await t.manager.onMac()).toEqual([
      {
        key: FOLDER,
        circle: STUDIO,
        circleName: 'Studio',
        name: 'Cover art',
        root: '/tmp/cover',
        role: 'editor',
        defaultRole: 'editor',
        people: 2,
        managers: [SAM.slice(0, 1)],
        ended: null,
      },
    ]);
  });
});

describe('removing from this Mac', () => {
  it('stops syncing, forgets it, withdraws the join request, and keeps the files unless asked', async () => {
    const t = setup();
    t.offer(goodOffer);
    await t.manager.add(STUDIO, FOLDER, '/tmp/cover');
    t.requests.length = 0;
    await t.manager.remove(FOLDER, { trash: false });
    expect(t.requests).toEqual([{ op: 'folder-unmirror', key: FOLDER, forget: true }, { op: 'folder-close', key: FOLDER }]);
    expect(t.forgotten).toEqual([FOLDER]);
    expect(t.deleted).toEqual([[STUDIO, FOLDER_JOINS_APP, FOLDER]]);
    expect(t.trashed).toEqual([]);
    expect(t.manager.localKeys()).toEqual([]);
  });

  it('moves the files to the Trash when asked', async () => {
    const t = setup();
    t.offer(goodOffer);
    await t.manager.add(STUDIO, FOLDER, '/tmp/cover');
    await t.manager.remove(FOLDER, { trash: true });
    expect(t.trashed).toEqual(['/tmp/cover']);
  });
});

describe('as a manager', () => {
  async function managing(opts: Parameters<typeof setup>[0] = {}) {
    const t = setup(opts);
    await t.manager.share(STUDIO, { name: 'Cover art', source: null, role: 'editor' });
    t.requests.length = 0;
    return t;
  }
  const adds = (requests: FolderRequest[]) => requests.filter((r) => r.op === 'folder-add-writer');
  /** Waits for the reconciles join records started. Calling `reconcile` again would ask for a rerun. */
  const settled = (manager: SharedFolderManager) =>
    Promise.all((manager as unknown as { running: Map<string, Promise<void>> }).running.values());

  it('adds a member who asked to join at the default role', async () => {
    const t = await managing();
    t.manager.onJoinRecord(join(SAM, intro(SAM, hex('d'))));
    await settled(t.manager);
    expect(adds(t.requests)).toEqual([{ op: 'folder-add-writer', key: FOLDER, intro: intro(SAM, hex('d')) }]);
  });

  it('leaves out readers, writers already added, requests made for someone else, and non-members', async () => {
    const t = await managing({
      members: [ME, SAM],
      summary: summary({
        people: [
          { identity: ME, name: 'Jordan', role: 'manager' },
          { identity: SAM, name: 'Sam', role: 'reader' },
        ],
      }),
    });
    t.manager.onJoinRecord(join(SAM, intro(SAM, hex('d'))));
    t.manager.onJoinRecord(join(PRIYA, intro(SAM, hex('7'))));
    t.manager.onJoinRecord(join(hex('4'), intro(hex('4'), hex('6'))));
    await settled(t.manager);
    expect(adds(t.requests)).toEqual([]);
  });

  it('removes people who are no longer in the Circle', async () => {
    const t = await managing({
      members: [ME, SAM],
      summary: summary({ people: [{ identity: ME, name: 'Jordan', role: 'manager' }, { identity: PRIYA, name: 'Priya', role: 'editor' }] }),
    });
    await t.manager.reconcile(FOLDER);
    expect(t.requests.filter((r) => r.op === 'folder-remove-person')).toEqual([{ op: 'folder-remove-person', key: FOLDER, identity: PRIYA }]);
  });

  it('does nothing in a folder this device doesn’t manage', async () => {
    const t = await managing({ summary: summary({ role: 'editor' }) });
    t.manager.onJoinRecord(join(SAM, intro(SAM, hex('d'))));
    await settled(t.manager);
    expect(ops(t.requests)).toEqual(['folder-summary']);
  });

  it('remembers whether this person may write, saving only when that changes', async () => {
    const opts = { summary: summary({ role: null }) };
    const t = setup(opts);
    t.offer(goodOffer);
    await t.manager.add(STUDIO, FOLDER, '/tmp/cover');
    const seen: Array<boolean | undefined> = [];
    for (const role of [null, 'reader', 'reader', 'editor', 'reader'] as const) {
      opts.summary = summary({ role });
      const before = t.saved.length;
      await t.manager.reconcile(FOLDER);
      seen.push(t.saved.length > before ? t.saved.at(-1)!.writable : undefined);
    }
    expect(seen).toEqual([undefined, false, undefined, true, false]);
    expect(t.saved.at(-1)).toMatchObject({ root: '/tmp/cover', name: 'Cover art' });
  });

  it('waits until this device can write, after a reader is made a manager', async () => {
    // A reader's device stops being a writer, so the new manager can't append until another
    // manager adds it back. Its own join request is the one it would try to add.
    const t = await managing({ summary: summary({ writable: false, writers: [{ identity: SAM, writer: hex('b') }] }) });
    t.manager.onJoinRecord(join(ME, intro(ME, hex('c'))));
    await settled(t.manager);
    expect(ops(t.requests)).toEqual(['folder-summary']);
    expect(t.logs).not.toContain('shared folder reconcile failed');
  });
});

describe('starting', () => {
  it('reopens and mirrors every folder on this Mac, and one that fails doesn’t stop the rest', async () => {
    const t = setup();
    t.saved.push(
      { circle: STUDIO, name: 'A', secrets: { key: hex('a'), encryptionKey: hex('e'), namespace: 'a' }, root: '/tmp/a' },
      { circle: STUDIO, name: 'B', secrets: { key: hex('b'), encryptionKey: hex('e'), namespace: 'b' }, root: '/tmp/b' }
    );
    const failing = new SharedFolderManager({
      ...((t.manager as unknown as { deps: SharedFolderDeps }).deps),
      request: async (body) => {
        t.requests.push(body);
        if (body.op === 'folder-open' && body.folder.key === hex('a')) throw new Error('boom');
        return {};
      },
    });
    await failing.start();
    expect(t.requests.map((r) => `${r.op}:${'key' in r ? r.key.slice(0, 1) : r.op === 'folder-open' ? r.folder.key.slice(0, 1) : ''}`)).toEqual([
      'folder-open:a',
      'folder-open:b',
      'folder-mirror:b',
    ]);
    expect(t.logs).toEqual(['shared folder failed to open']);
  });
});

describe('reconciling around a Circles restart', () => {
  const stored: LocalSharedFolder = { circle: STUDIO, circleName: 'Studio', name: 'Cover art', secrets: { key: FOLDER, encryptionKey: hex('e'), namespace: 'ns' }, root: '/tmp/cover' };

  /** A manager whose network process knows only the folders opened since `restart()`. */
  function restarting(summaries: Array<() => Promise<SharedFolderSummary>> = []) {
    const t = setup();
    t.saved.push(stored);
    const opened = new Set<string>();
    const manager = new SharedFolderManager({
      ...((t.manager as unknown as { deps: SharedFolderDeps }).deps),
      request: async (body) => {
        t.requests.push(body);
        if (body.op === 'folder-open') opened.add(body.folder.key);
        if (body.op === 'folder-summary') {
          if (!opened.has(body.key)) throw new Error('That folder isn’t open.');
          return { summary: await (summaries.shift() ?? (async () => summary()))() };
        }
        return {};
      },
    });
    const restart = () => {
      opened.clear();
      t.requests.length = 0;
    };
    return { ...t, manager, restart };
  }

  it('waits for start to open a folder before reconciling it', async () => {
    const t = restarting();
    await t.manager.start();
    t.restart();
    // Main starts the manager on ready; the network process's first snapshot follows at once.
    await Promise.all([t.manager.start(), t.manager.reconcile(FOLDER)]);
    expect(t.logs).not.toContain('shared folder reconcile failed');
    expect(ops(t.requests)).toEqual(['folder-open', 'folder-mirror', 'folder-summary']);
  });

  it('runs again after start when a reconcile begun while Circles were down reaches the new process first', async () => {
    // Main holds a request until the new network process is ready, then starts the manager in
    // the same tick; start's folder-open follows the held request.
    let ready!: () => void;
    let down = false;
    let up = Promise.resolve();
    const t = setup();
    t.saved.push(stored);
    const opened = new Set<string>();
    const manager = new SharedFolderManager({
      ...((t.manager as unknown as { deps: SharedFolderDeps }).deps),
      request: async (body) => {
        if (down) await up;
        t.requests.push(body);
        if (body.op === 'folder-open') opened.add(body.folder.key);
        if (body.op === 'folder-summary' && !opened.has(body.key)) throw new Error('That folder isn’t open.');
        if (body.op === 'folder-summary') return { summary: summary() };
        return {};
      },
    });
    await manager.start();
    // Circles stop.
    opened.clear();
    down = true;
    up = new Promise<void>((resolve) => (ready = resolve));
    t.requests.length = 0;
    const held = manager.reconcile(FOLDER);
    await Promise.resolve();
    // Circles are ready again.
    down = false;
    ready();
    const started = manager.start();
    await Promise.all([held, started]);
    expect(t.logs).not.toContain('shared folder reconcile failed');
    expect(ops(t.requests)).toEqual(['folder-summary', 'folder-open', 'folder-mirror', 'folder-summary']);
  });

  it('runs a reconcile again when one was asked for while busy', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const people = (role: 'reader' | 'editor') => [
      { identity: ME, name: 'Jordan', role: 'manager' as const },
      { identity: SAM, name: 'Sam', role },
    ];
    const t = restarting([
      async () => {
        await held;
        return summary({ people: people('reader') });
      },
      async () => summary({ people: people('editor') }),
    ]);
    // Before start, so its own reconcile finds no folder yet.
    t.manager.onJoinRecord(join(SAM, intro(SAM, hex('d'))));
    await t.manager.start();
    t.requests.length = 0;
    const first = t.manager.reconcile(FOLDER);
    // Sam's role changes while the first still waits for its summary.
    const second = t.manager.reconcile(FOLDER);
    release();
    await Promise.all([first, second]);
    expect(ops(t.requests)).toEqual(['folder-summary', 'folder-summary', 'folder-add-writer']);
    expect(t.requests.filter((r) => r.op === 'folder-add-writer')).toEqual([{ op: 'folder-add-writer', key: FOLDER, intro: intro(SAM, hex('d')) }]);
  });

  it('still logs a reconcile that fails for another reason', async () => {
    const t = restarting([
      async () => {
        throw new Error('boom');
      },
    ]);
    await t.manager.start();
    await t.manager.reconcile(FOLDER);
    expect(t.logs).toEqual(['shared folder reconcile failed']);
    // The request that failed, and the error's name, never its message.
    expect(t.logged.at(-1)?.data).toEqual({ folder: FOLDER.slice(0, 8), step: 'folder-summary', error: 'Error' });
  });
});

describe('pausing a folder’s sync on this Mac', () => {
  const ROOT = `${HOME}/Circles/Studio/Cover art`;
  const added = async () => {
    const t = setup();
    t.offer(goodOffer);
    await t.manager.add(STUDIO, FOLDER, ROOT);
    t.requests.length = 0;
    return t;
  };

  it('pause stops the mirror without forgetting it, and resume mirrors it at its root again', async () => {
    const t = await added();
    await t.manager.pause(FOLDER);
    await t.manager.pause(FOLDER);
    expect(t.requests).toEqual([{ op: 'folder-unmirror', key: FOLDER, forget: false }]);
    await t.manager.resume(FOLDER);
    await t.manager.resume(FOLDER);
    expect(t.requests).toEqual([
      { op: 'folder-unmirror', key: FOLDER, forget: false },
      { op: 'folder-mirror', key: FOLDER, root: ROOT },
    ]);
  });

  it('start skips a paused folder', async () => {
    const t = await added();
    await t.manager.pause(FOLDER);
    t.requests.length = 0;
    await t.manager.start();
    expect(ops(t.requests)).toEqual(['folder-open']);
  });

  it('remove clears a pause', async () => {
    const t = await added();
    await t.manager.pause(FOLDER);
    await t.manager.remove(FOLDER, { trash: false });
    t.requests.length = 0;
    await t.manager.add(STUDIO, FOLDER, ROOT);
    expect(ops(t.requests)).toContain('folder-mirror');
    t.requests.length = 0;
    await t.manager.resume(FOLDER);
    expect(t.requests).toEqual([]);
  });

  it('pause and resume refuse a folder this Mac hasn’t added', async () => {
    const t = setup();
    await expect(t.manager.pause(FOLDER)).rejects.toThrow(`That folder isn’t on ${THIS_HOST}.`);
    await expect(t.manager.resume(FOLDER)).rejects.toThrow(`That folder isn’t on ${THIS_HOST}.`);
    expect(t.requests).toEqual([]);
  });
});
