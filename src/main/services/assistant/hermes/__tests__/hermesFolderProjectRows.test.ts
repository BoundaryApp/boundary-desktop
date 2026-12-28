import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recordDebugLog } from '../../../../__tests__/recordDebugLog';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';
import { ensureFolderProjectRows, type FolderProjectRowGateway } from '../hermesFolderProjectRows';
import type { GatewayProjectInfo } from '../hermesProjectsMerge';
import {
  listStoredHermesProjects,
  replaceStoredHermesProjects,
  resetHermesProjectsStoreForTests,
} from '../hermesProjectStore';

function record(partial: Partial<HermesProjectRecord> = {}): HermesProjectRecord {
  return {
    id: 'b1',
    name: 'Site',
    slug: 'site',
    hostPath: '/Users/a/site',
    containerPath: '/Users/a/site',
    kind: 'host-folder',
    hermesProjectId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

function row(id: string, primaryPath: string | null): GatewayProjectInfo {
  return { id, slug: 'site', name: 'Site', primaryPath };
}

let calls: string[];

function gateway(overrides: Partial<FolderProjectRowGateway> = {}): FolderProjectRowGateway {
  return {
    createProject: vi.fn(async (p) => {
      calls.push(`create ${p.slug} ${p.path}`);
      return 'p_00000001';
    }),
    addProjectFolder: vi.fn(async (id, path) => {
      calls.push(`add ${id} ${path}`);
    }),
    removeProjectFolder: vi.fn(async (id, path) => {
      calls.push(`remove ${id} ${path}`);
    }),
    renameProject: vi.fn(async (id, name) => {
      calls.push(`rename ${id} ${name}`);
    }),
    ...overrides,
  };
}

function stored(projects: HermesProjectRecord[]): HermesProjectRecord[] {
  replaceStoredHermesProjects(projects);
  return projects;
}

beforeEach(() => {
  resetHermesProjectsStoreForTests();
  calls = [];
});

describe('ensureFolderProjectRows (ADR 0080 §3, §8)', () => {
  it('creates a row for a project with no id or an fs: id and stores the id', async () => {
    for (const hermesProjectId of [null, 'fs:/opt/projects/site']) {
      resetHermesProjectsStoreForTests();
      calls = [];
      const projects = stored([record({ hermesProjectId })]);
      expect(await ensureFolderProjectRows(gateway(), [], projects)).toEqual({ changed: true });
      expect(calls).toEqual(['create site /Users/a/site']);
      expect(listStoredHermesProjects()[0].hermesProjectId).toBe('p_00000001');
    }
  });

  it('adopts the row Hermes says already has the folder', async () => {
    const projects = stored([record()]);
    const createProject = vi.fn(async () => {
      throw new Error("folder already belongs to project 'site' (p_1234abcd); switch to it instead of creating a duplicate");
    });
    await ensureFolderProjectRows(gateway({ createProject }), [], projects);
    expect(createProject).toHaveBeenCalledTimes(1);
    expect(listStoredHermesProjects()[0].hermesProjectId).toBe('p_1234abcd');
    // The adopted row may carry an older name; the record's name is the user's.
    expect(calls).toEqual(['rename p_1234abcd Site']);
  });

  it("gives an adopted row the record's name, and adopts it when the rename fails", async () => {
    const projects = stored([record()]);
    const stale = { ...row('p_aaaaaaaa', '/Users/a/site'), name: 'Old site' };
    await ensureFolderProjectRows(gateway(), [stale], projects);
    expect(calls).toEqual(['rename p_aaaaaaaa Site']);

    resetHermesProjectsStoreForTests();
    calls = [];
    const again = stored([record()]);
    const lines = recordDebugLog();
    const renameProject = vi.fn(async () => {
      throw new Error('database is locked');
    });
    await ensureFolderProjectRows(gateway({ renameProject }), [stale], again);
    expect(listStoredHermesProjects()[0].hermesProjectId).toBe('p_aaaaaaaa');
    expect(lines).toEqual([
      { area: 'projects', message: 'project row rename failed', data: { projectId: 'b1', errorName: 'Error' } },
    ]);
  });

  it('removes the folder the project had before Change folder from a row missing from the list', async () => {
    const projects = stored([record({ hermesProjectId: 'p_aaaaaaaa' })]);
    await ensureFolderProjectRows(gateway(), [], projects, new Map([['b1', '/opt/projects/site']]));
    expect(calls).toEqual(['add p_aaaaaaaa /Users/a/site', 'remove p_aaaaaaaa /opt/projects/site']);
  });

  it('adopts a listed row whose primary path is the folder without creating one', async () => {
    const projects = stored([record()]);
    await ensureFolderProjectRows(gateway(), [row('p_aaaaaaaa', '/Users/a/site')], projects);
    expect(calls).toEqual([]);
    expect(listStoredHermesProjects()[0].hermesProjectId).toBe('p_aaaaaaaa');
  });

  it('re-points a row that still names the old folder: add, then remove', async () => {
    const projects = stored([
      record({ hermesProjectId: 'p_aaaaaaaa', legacyContainerPath: '/opt/projects/site' }),
    ]);
    await ensureFolderProjectRows(gateway(), [row('p_aaaaaaaa', '/opt/projects/site')], projects);
    expect(calls).toEqual(['add p_aaaaaaaa /Users/a/site', 'remove p_aaaaaaaa /opt/projects/site']);
  });

  it('re-points a row missing from the list by its id, then removes the legacy folder', async () => {
    const projects = stored([
      record({ hermesProjectId: 'p_aaaaaaaa', legacyContainerPath: '/opt/projects/site' }),
    ]);
    await ensureFolderProjectRows(gateway(), [], projects);
    expect(calls).toEqual(['add p_aaaaaaaa /Users/a/site', 'remove p_aaaaaaaa /opt/projects/site']);
    expect(listStoredHermesProjects()[0].hermesProjectId).toBe('p_aaaaaaaa');
  });

  it('creates a row when the stored id no longer exists', async () => {
    const projects = stored([record({ hermesProjectId: 'p_aaaaaaaa' })]);
    const addProjectFolder = vi.fn(async () => {
      throw new Error('no such project: p_aaaaaaaa');
    });
    await ensureFolderProjectRows(gateway({ addProjectFolder }), [], projects);
    expect(calls).toEqual(['create site /Users/a/site']);
    expect(listStoredHermesProjects()[0].hermesProjectId).toBe('p_00000001');
  });

  it('makes no calls when the row already points at the folder', async () => {
    const projects = stored([record({ hermesProjectId: 'p_aaaaaaaa' })]);
    expect(await ensureFolderProjectRows(gateway(), [row('p_aaaaaaaa', '/Users/a/site')], projects)).toEqual({
      changed: false,
    });
    expect(calls).toEqual([]);
  });

  it('leaves empty projects and folder projects in the library alone', async () => {
    const projects = stored([
      record({ id: 'e', kind: 'empty', containerPath: '/opt/projects/notes' }),
      record({ id: 'l', containerPath: '/opt/projects/work', hostPath: '/tmp/work' }),
    ]);
    await ensureFolderProjectRows(gateway(), [], projects);
    expect(calls).toEqual([]);
  });

  it('does not bring back a project removed or changed while its row was being made', async () => {
    const projects = stored([record()]);
    const createProject = vi.fn(async () => {
      replaceStoredHermesProjects([record({ id: 'other', slug: 'other' })]);
      return 'p_00000001';
    });
    await ensureFolderProjectRows(gateway({ createProject }), [], projects);
    expect(listStoredHermesProjects().map((p) => p.id)).toEqual(['other']);

    resetHermesProjectsStoreForTests();
    const again = stored([record()]);
    const moving = vi.fn(async () => {
      replaceStoredHermesProjects([record({ hostPath: '/Users/a/next', containerPath: '/Users/a/next' })]);
      return 'p_00000001';
    });
    await ensureFolderProjectRows(gateway({ createProject: moving }), [], again);
    expect(listStoredHermesProjects()).toEqual([
      expect.objectContaining({ containerPath: '/Users/a/next', hermesProjectId: null }),
    ]);
  });

  it('logs one project failing and still does the others', async () => {
    const projects = stored([
      record({ id: 'one', slug: 'one', containerPath: '/Users/a/one' }),
      record({ id: 'two', slug: 'two', containerPath: '/Users/a/two' }),
    ]);
    const createProject = vi.fn(async (p: { slug: string }) => {
      if (p.slug === 'one') throw new Error('database is locked');
      return 'p_00000002';
    });
    const lines = recordDebugLog();
    await ensureFolderProjectRows(gateway({ createProject }), [], projects);
    expect(lines).toEqual([
      { area: 'projects', message: 'project row failed', data: { projectId: 'one', errorName: 'Error' } },
    ]);
    expect(listStoredHermesProjects().find((p) => p.id === 'two')?.hermesProjectId).toBe('p_00000002');
  });

  it('logs a project that keeps failing once, and again after it worked', async () => {
    let broken = true;
    const createProject = vi.fn(async () => {
      if (broken) throw new Error('database is locked');
      return 'p_00000009';
    });
    const lines = recordDebugLog();
    const list = () => ensureFolderProjectRows(gateway({ createProject }), [], [record({ id: 'streak' })]);
    await list();
    await list();
    expect(lines).toHaveLength(1);

    broken = false;
    await list();
    broken = true;
    await list();
    expect(lines).toHaveLength(2);
  });
});
