import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';
import { createFakeStackHost, type FakeStackHost } from '../../../stackHost/fakeStackHost';

// The refresh Boundary runs on stack start in place of the stack's project-index-refresh.sh.

const h = vi.hoisted(() => ({
  host: null as unknown as FakeStackHost,
  projects: [] as HermesProjectRecord[],
}));

vi.mock('../../../stackHost/capabilities', async () =>
  (await import('../../../stackHost/fakeStackHost')).fakeCapabilitiesModule(() => h.host.capabilities)
);

vi.mock('electron', async () => {
  const nodeOs = await import('node:os');
  const nodePath = await import('node:path');
  return {
    app: { getPath: () => nodePath.join(nodeOs.tmpdir(), 'project-index-refresh'), getName: () => 'Boundary' },
    BrowserWindow: { fromWebContents: (): null => null },
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    shell: { showItemInFolder: vi.fn(), openPath: vi.fn() },
  };
});

vi.mock('../hermesProjectStore', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getStoredHermesProject: (id: string) => h.projects.find((p) => p.id === id) ?? null,
  listStoredHermesProjects: () => h.projects,
}));

import { refreshStaleProjectIndexes } from '../hermesProjectSources';
import { MANIFEST_NAME, writeIndex } from '../projectSourcesModel';

const temps: string[] = [];

function project(id: string, files: Record<string, string>): HermesProjectRecord {
  const hostPath = fs.mkdtempSync(path.join(os.tmpdir(), `bd-idx-${id}-`));
  temps.push(hostPath);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(hostPath, rel)), { recursive: true });
    fs.writeFileSync(path.join(hostPath, rel), text);
  }
  return { id, name: id, kind: 'host-folder', hostPath } as HermesProjectRecord;
}

const SOURCES = 'version: 1\nsources:\n  - id: project\n    path: .\n    retrieval: files\n';
const projectSources = [
  { id: 'project', path: '.', retrieval: 'files' as const, include: ['**/*.md'], exclude: [] as string[] },
];

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('refreshStaleProjectIndexes', () => {
  it('rewrites stale generated indexes and leaves the rest alone', async () => {
    h.host = createFakeStackHost({ capabilities: { hostFolders: true } });
    const stale = project('stale', { 'sources.yaml': SOURCES, 'a.md': '# A\n' });
    const fresh = project('fresh', { 'sources.yaml': SOURCES, 'b.md': '# B\n' });
    await writeIndex(fresh.hostPath, projectSources, true);
    const hand = project('hand', { 'sources.yaml': SOURCES, 'INDEX.md': '# My map\n', 'c.md': '# C\n' });
    const plain = project('plain', { 'd.md': '# D\n' });
    h.projects = [stale, fresh, hand, plain];

    expect(await refreshStaleProjectIndexes()).toEqual({
      refreshed: 1,
      fresh: 1,
      handWritten: 1,
      failed: 0,
    });
    expect(fs.readFileSync(path.join(stale.hostPath, 'INDEX.md'), 'utf8')).toContain('`a.md`');
    expect(fs.readFileSync(path.join(hand.hostPath, 'INDEX.md'), 'utf8')).toBe('# My map\n');
    expect(fs.existsSync(path.join(hand.hostPath, MANIFEST_NAME))).toBe(false);
    expect(fs.existsSync(path.join(plain.hostPath, 'INDEX.md'))).toBe(false);
  });

  it('does nothing on a host without hostFolders', async () => {
    h.host = createFakeStackHost({ capabilities: { hostFolders: false } });
    const stale = project('remote', { 'sources.yaml': SOURCES, 'a.md': '# A\n' });
    h.projects = [stale];
    expect(await refreshStaleProjectIndexes()).toEqual({
      refreshed: 0,
      fresh: 0,
      handWritten: 0,
      failed: 0,
    });
    expect(fs.existsSync(path.join(stale.hostPath, 'INDEX.md'))).toBe(false);
  });
});
