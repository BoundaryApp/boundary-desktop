import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordDebugLog } from '../../../../__tests__/recordDebugLog';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';

/**
 * Folder projects at their own path (ADR 0080 §1–§3): what create and Change folder store, and
 * which gateway calls give the project its Hermes row. Test folders live under the system temp
 * folder, which the containers reserve, so the path picker is the identity here.
 */

const recreate = vi.fn();
const calls: string[] = [];
let rows: Array<{ id: string; slug: string; name: string; primaryPath: string | null }> = [];
let envRoot = '';
let deleteFails = false;

vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    setActiveProject: vi.fn(async (id: string | null) => {
      calls.push(`set_active ${id}`);
    }),
    listProjects: vi.fn(async () => ({ projects: rows, activeId: null })),
    createProject: vi.fn(async (p: { slug: string; path: string; name: string }) => {
      calls.push(`create ${p.path}`);
      rows = [...rows, { id: 'p_00000001', slug: p.slug, name: p.name, primaryPath: p.path }];
      return 'p_00000001';
    }),
    addProjectFolder: vi.fn(async (id: string, folder: string) => {
      calls.push(`add ${id} ${folder}`);
      rows = rows.map((row) => (row.id === id ? { ...row, primaryPath: folder } : row));
    }),
    removeProjectFolder: vi.fn(async (id: string, folder: string) => {
      calls.push(`remove ${id} ${folder}`);
    }),
    renameProject: vi.fn(async (id: string, name: string) => {
      calls.push(`rename ${id} ${name}`);
    }),
    deleteProject: vi.fn(async (id: string) => {
      calls.push(`delete ${id}`);
      if (deleteFails) throw new Error('database is locked');
      rows = rows.filter((row) => row.id !== id);
    }),
  }),
}));

vi.mock('../../AssistantStackService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../AssistantStackService')>()),
  recreateHermesForProjectMounts: () => recreate(),
}));

// A folder named `in-library` stands for a path the containers reserve.
vi.mock('../hermesProjectsOverlay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermesProjectsOverlay')>()),
  folderProjectContainerPath: (hostPath: string, slug: string) =>
    path.basename(hostPath) === 'in-library' ? `/opt/projects/${slug}` : hostPath,
  removeProjectMountPoint: vi.fn(),
  writeHermesProjectsOverlay: vi.fn(),
  ensureProjectMountPoints: vi.fn(),
}));

vi.mock('../../coding/codingMounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../coding/codingMounts')>()),
  persistFolderStackEnv: vi.fn(),
}));

// A folder create runs as a durable run: a memory journal, and a ready stack at this location.
const journal = vi.hoisted(() => ({ store: null as import('durable-runs').RunStore | null }));
vi.mock('../../../runs/runJournal', () => ({ getRunJournal: () => journal.store }));
vi.mock('../../stackLifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stackLifecycle')>()),
  getAssistantStackLifecycle: () => ({ phase: 'ready' }),
  onAssistantStackLifecycle: (): (() => void) => () => undefined,
}));
vi.mock('../../stackLocationScope', () => ({ stackLocationScope: () => 'local:/stack' }));
vi.mock('../../../windows', () => ({ broadcast: vi.fn() }));

vi.mock('../../resolveAssistantRoot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../resolveAssistantRoot')>()),
  resolveActiveAssistantRoot: () => envRoot,
}));

import { makeFolder } from '../../coding/__tests__/codingDeps';
import {
  changeHermesProjectFolder,
  createHostFolderHermesProject,
  listHermesProjects,
  resetProjectCreateRunsForTests,
} from '../hermesProjects';
import {
  listStoredHermesProjects,
  resetHermesProjectsStoreForTests,
  upsertStoredHermesProject,
} from '../hermesProjectStore';

let tmp: string;

beforeEach(() => {
  journal.store = memoryStore();
  resetProjectCreateRunsForTests();
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folder-rows-')));
  envRoot = makeFolder(tmp, 'stack');
  resetHermesProjectsStoreForTests();
  recreate.mockReset().mockResolvedValue({ success: true });
  calls.length = 0;
  rows = [];
  deleteFails = false;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('creating a folder project (ADR 0080 §1, §3)', () => {
  it('stores its own path, creates its row and activates it by that id', async () => {
    const folder = makeFolder(tmp, 'site');
    const result = await createHostFolderHermesProject({ hostPath: folder });

    expect(result.success).toBe(true);
    const [project] = listStoredHermesProjects();
    expect(project).toMatchObject({ containerPath: folder, hermesProjectId: 'p_00000001' });
    expect(project.legacyContainerPath).toBeUndefined();
    expect(calls).toEqual([`create ${folder}`, 'set_active p_00000001']);
  });
});

describe('Change folder (ADR 0080 §1, §3)', () => {
  it('moves the path, clears the legacy path and re-points the row', async () => {
    const old = makeFolder(tmp, 'old');
    const next = makeFolder(tmp, 'next');
    const project: HermesProjectRecord = {
      id: 'b1',
      name: 'Site',
      slug: 'site',
      hostPath: old,
      containerPath: old,
      legacyContainerPath: '/opt/projects/site',
      kind: 'host-folder',
      hermesProjectId: 'p_aaaaaaaa',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    upsertStoredHermesProject(project);
    rows = [{ id: 'p_aaaaaaaa', slug: 'site', name: 'Site', primaryPath: old }];

    const result = await changeHermesProjectFolder({ projectId: 'b1', hostPath: next });

    expect(result.success).toBe(true);
    const [stored] = listStoredHermesProjects();
    expect(stored).toMatchObject({ hostPath: next, containerPath: next, hermesProjectId: 'p_aaaaaaaa' });
    expect(stored.legacyContainerPath).toBeUndefined();
    expect(calls).toEqual([`add p_aaaaaaaa ${next}`, `remove p_aaaaaaaa ${old}`, 'set_active p_aaaaaaaa']);
  });
});

describe('Change folder between the library and an own path (ADR 0080 §1, §3)', () => {
  function stored(partial: Partial<HermesProjectRecord>): void {
    upsertStoredHermesProject({
      id: 'b1',
      name: 'Site',
      slug: 'site',
      hostPath: '',
      containerPath: '',
      kind: 'host-folder',
      hermesProjectId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...partial,
    });
  }

  it("deletes the own-path row when the project moves into the library", async () => {
    const old = makeFolder(tmp, 'old');
    const next = makeFolder(tmp, 'in-library');
    stored({ hostPath: old, containerPath: old, hermesProjectId: 'p_aaaaaaaa' });
    rows = [{ id: 'p_aaaaaaaa', slug: 'site', name: 'Site', primaryPath: old }];

    const result = await changeHermesProjectFolder({ projectId: 'b1', hostPath: next });

    expect(result.success).toBe(true);
    expect(listStoredHermesProjects()[0]).toMatchObject({
      containerPath: '/opt/projects/site',
      hermesProjectId: 'fs:/opt/projects/site',
    });
    expect(calls).toEqual(['delete p_aaaaaaaa', 'set_active fs:/opt/projects/site']);
  });

  it('logs a failed delete and still changes the folder', async () => {
    const old = makeFolder(tmp, 'old');
    const next = makeFolder(tmp, 'in-library');
    stored({ hostPath: old, containerPath: old, hermesProjectId: 'p_aaaaaaaa' });
    deleteFails = true;
    const lines = recordDebugLog();

    const result = await changeHermesProjectFolder({ projectId: 'b1', hostPath: next });

    expect(result.success).toBe(true);
    expect(listStoredHermesProjects()[0].containerPath).toBe('/opt/projects/site');
    expect(lines).toContainEqual({
      area: 'projects',
      message: 'change folder: projects.delete failed',
      data: { projectId: 'b1', rowId: 'p_aaaaaaaa', errorName: 'Error' },
    });
  });

  it('removes the library folder from a row projects.list hides when the project moves out', async () => {
    const old = makeFolder(tmp, 'in-library');
    const next = makeFolder(tmp, 'next');
    stored({ hostPath: old, containerPath: '/opt/projects/site', hermesProjectId: 'p_aaaaaaaa' });
    // The placeholder is gone, so projects.list hides the row.
    rows = [];

    const result = await changeHermesProjectFolder({ projectId: 'b1', hostPath: next });

    expect(result.success).toBe(true);
    expect(calls).toEqual([
      `add p_aaaaaaaa ${next}`,
      'remove p_aaaaaaaa /opt/projects/site',
      'set_active p_aaaaaaaa',
    ]);
  });
});

describe('listing projects (ADR 0080 §8)', () => {
  it('re-points a moved project whose row still names its library path', async () => {
    const folder = makeFolder(tmp, 'site');
    upsertStoredHermesProject({
      id: 'b1',
      name: 'Site',
      slug: 'site',
      hostPath: folder,
      containerPath: folder,
      legacyContainerPath: '/opt/projects/site',
      kind: 'host-folder',
      hermesProjectId: 'p_aaaaaaaa',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    rows = [{ id: 'p_aaaaaaaa', slug: 'site', name: 'Site', primaryPath: '/opt/projects/site' }];

    await listHermesProjects();

    expect(calls).toEqual([`add p_aaaaaaaa ${folder}`, 'remove p_aaaaaaaa /opt/projects/site']);
    expect(listStoredHermesProjects()).toEqual([expect.objectContaining({ containerPath: folder })]);
  });
});
