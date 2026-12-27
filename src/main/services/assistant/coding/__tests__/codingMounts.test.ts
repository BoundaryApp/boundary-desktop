import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';
import {
  resetHermesProjectsStoreForTests,
  upsertStoredHermesProject,
} from '../../hermes/hermesProjectStore';
import { codingPathAliases } from '../codingGrantRules';
import { addCodingGrantRecord, resetCodingGrantStoreForTests } from '../codingGrantStore';
import { localStackFiles } from '../../../stackHost/localStackHost';
import { EnvKeyRefusedError, projectEnvViaFiles, type ProjectEnv } from '../../projectEnv';
import {
  folderStackEnv,
  currentStackDataMasks,
  ensureStackDataMaskSource,
  persistFolderStackEnv,
} from '../codingMounts';

const readOnlyRoots = vi.hoisted(() => vi.fn<() => Promise<string[]>>());
vi.mock('@boundary/circles/main', () => ({ readOnlySharedFolderRoots: readOnlyRoots }));
beforeEach(() => {
  readOnlyRoots.mockReset().mockResolvedValue([]);
});

function project(partial: Partial<HermesProjectRecord>): HermesProjectRecord {
  return {
    id: 'p1',
    name: 'Portfolio',
    hostPath: '/Users/ada/Projects/portfolio',
    containerPath: '/opt/projects/portfolio',
    slug: 'portfolio',
    kind: 'host-folder',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

describe('codingPathAliases', () => {
  it('pairs each host-folder project’s /opt/projects path with its host path, sorted', () => {
    expect(
      codingPathAliases([
        project({ id: 'b', containerPath: '/opt/projects/zeta', hostPath: '/srv/zeta/' }),
        project({ id: 'a' }),
        project({ id: 'c', kind: 'empty', containerPath: '/opt/projects/notes', hostPath: '/x' }),
      ])
    ).toBe('/opt/projects/portfolio=/Users/ada/Projects/portfolio;/opt/projects/zeta=/srv/zeta');
  });

  it('leaves out paths the format can’t express', () => {
    expect(
      codingPathAliases([
        project({ hostPath: '/Users/ada/a;b' }),
        project({ id: 'x', hostPath: '/Users/ada/a=b' }),
        project({ id: 'y', hostPath: "/Users/ada/it's" }),
      ])
    ).toBe('');
  });

  it('writes no alias for a project bound at its own path (ADR 0080 §6)', () => {
    expect(
      codingPathAliases([project({ hostPath: '/Users/ada/x', containerPath: '/Users/ada/x' })])
    ).toBe('');
  });

  it('keeps spaces', () => {
    expect(codingPathAliases([project({ hostPath: '/Users/ada/My Site' })])).toBe(
      '/opt/projects/portfolio=/Users/ada/My Site'
    );
  });
});

describe('folderStackEnv', () => {
  beforeEach(() => {
    resetCodingGrantStoreForTests();
    resetHermesProjectsStoreForTests();
  });

  it('sets the roots, both "app will ask" flags, the aliases and the write roots', async () => {
    upsertStoredHermesProject(project({ codingEnabled: true }));
    addCodingGrantRecord({
      hostPath: '/Users/ada/Code/api',
      projectId: 'p1',
      origin: 'add',
      createdByBoundary: false,
    });
    expect(await folderStackEnv()).toEqual({
      CODING_EXTRA_ROOTS: ':/Users/ada/Code/api:/Users/ada/Projects/portfolio',
      CODING_ROOTS_APP_MANAGED: '1',
      CONTEXT_ROOTS_APP_MANAGED: '1',
      CODING_PATH_ALIASES: '/opt/projects/portfolio=/Users/ada/Projects/portfolio',
      HERMES_EXTRA_WRITE_ROOTS: '',
    });
  });

  it('lists a folder project as a write root and not as a coding root', async () => {
    upsertStoredHermesProject(project({ hostPath: '/Users/ada/Notes', containerPath: '/Users/ada/Notes' }));
    expect(await folderStackEnv()).toMatchObject({
      CODING_EXTRA_ROOTS: '',
      HERMES_EXTRA_WRITE_ROOTS: ':/Users/ada/Notes',
    });
  });

  it('gives the same write roots with coding on, which doesn’t recreate hermes', async () => {
    const notes = project({ hostPath: '/Users/ada/Notes', containerPath: '/Users/ada/Notes' });
    upsertStoredHermesProject(notes);
    const off = (await folderStackEnv()).HERMES_EXTRA_WRITE_ROOTS;
    upsertStoredHermesProject({ ...notes, codingEnabled: true });
    const on = await folderStackEnv();
    expect(on.CODING_EXTRA_ROOTS).toBe(':/Users/ada/Notes');
    expect(on.HERMES_EXTRA_WRITE_ROOTS).toBe(off);
  });
});

describe('persistFolderStackEnv', () => {
  let envRoot: string;
  beforeEach(() => {
    resetCodingGrantStoreForTests();
    resetHermesProjectsStoreForTests();
    envRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-env-root-'));
  });
  afterEach(() => fs.rmSync(envRoot, { recursive: true, force: true }));

  it('writes the variables to .env, quoting values with spaces, and keeps other lines', async () => {
    fs.writeFileSync(path.join(envRoot, '.env'), 'OPENCODE_SERVER_PASSWORD=pw\n');
    upsertStoredHermesProject(project({ hostPath: '/Users/ada/My Site' }));
    await persistFolderStackEnv(
      projectEnvViaFiles(localStackFiles({ stackRoot: envRoot, userContentRoot: () => envRoot })),
      ['/Users/ada/Code/api']
    );
    const env = fs.readFileSync(path.join(envRoot, '.env'), 'utf8');
    expect(env).toContain('OPENCODE_SERVER_PASSWORD=pw');
    expect(env).toContain('CODING_EXTRA_ROOTS=:/Users/ada/Code/api');
    expect(env).toContain('CODING_ROOTS_APP_MANAGED=1');
    expect(env).toContain('CONTEXT_ROOTS_APP_MANAGED=1');
    expect(env).toContain("CODING_PATH_ALIASES='/opt/projects/portfolio=/Users/ada/My Site'");
    expect(env).toMatch(/^HERMES_EXTRA_WRITE_ROOTS=$/m);
  });

  it('double-quotes a path with an apostrophe, which would end a single-quoted value', async () => {
    const folder = `/Users/ada/Ada's $5 "Notes"`;
    upsertStoredHermesProject(project({ hostPath: folder, containerPath: folder }));
    await persistFolderStackEnv(
      projectEnvViaFiles(localStackFiles({ stackRoot: envRoot, userContentRoot: () => envRoot }))
    );
    expect(fs.readFileSync(path.join(envRoot, '.env'), 'utf8')).toContain(
      String.raw`HERMES_EXTRA_WRITE_ROOTS=":/Users/ada/Ada's \$5 \"Notes\""`
    );
  });

  it('saves the coding variables on a stack that refuses the write roots', async () => {
    upsertStoredHermesProject(project({ hostPath: '/Users/ada/Notes', containerPath: '/Users/ada/Notes' }));
    const written: Record<string, string> = {};
    const refuse = (error: Error): ProjectEnv => ({
      set: async (values) => {
        if ('HERMES_EXTRA_WRITE_ROOTS' in values) throw error;
        Object.assign(written, values);
        return true;
      },
      unset: async () => false,
    });
    await persistFolderStackEnv(refuse(new EnvKeyRefusedError('not_allowed')), ['/Users/ada/Code/api']);
    expect(written).toMatchObject({ CODING_EXTRA_ROOTS: ':/Users/ada/Code/api', CODING_ROOTS_APP_MANAGED: '1' });
    // Any other failure, such as a busy lock, still fails the caller.
    await expect(persistFolderStackEnv(refuse(new Error('busy')))).rejects.toThrow('busy');
  });
});

describe('currentStackDataMasks', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) {
      fs.chmodSync(dir, 0o755);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scans every mounted folder once and lists each checkout data/ once', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-masks-'));
    temps.push(root);
    const stack = path.join(root, 'assistant');
    fs.mkdirSync(path.join(stack, 'data', 'hermes'), { recursive: true });
    fs.writeFileSync(path.join(stack, 'docker-compose.yml'), '');
    const masks = currentStackDataMasks([root, stack, `${root}/`]);
    expect(masks.dataDirs).toEqual([path.join(stack, 'data')]);
    expect(path.basename(masks.source)).toBe('empty-dir');
  });

  it('makes the mask source an empty read-only folder', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-mask-src-'));
    const source = path.join(root, 'coding', 'empty-dir');
    temps.push(source, root);
    ensureStackDataMaskSource(source);
    ensureStackDataMaskSource(source);
    expect(fs.readdirSync(source)).toEqual([]);
    expect(fs.statSync(source).mode & 0o777).toBe(0o555);
  });
});
