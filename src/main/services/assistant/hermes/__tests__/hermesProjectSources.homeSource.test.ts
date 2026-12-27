import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesProjectRecord, HermesSourceSpec } from '../../../../../shared/types/hermesProjectTypes';

// Reveal and Remove on a source written as `~/…` (BD-0814): both act on the folder under the
// home folder, as the index and the mount list do, never on the project's own folder.

const h = vi.hoisted(() => ({
  hub: '',
  home: '',
  openPath: vi.fn(async (_path: string) => ''),
  recreate: vi.fn(async (_options: { mountLabel?: string }) => ({ success: true })),
}));

vi.mock('electron', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  return {
    app: { getPath: () => path.join(os.tmpdir(), 'bd-home-source'), getName: () => 'Boundary' },
    BrowserWindow: { fromWebContents: (): null => null },
    dialog: {},
    shell: { openPath: h.openPath },
  };
});

vi.mock('../../../stackHost/capabilities', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasStackCapability: () => true,
  stackCapabilityRefusal: (): null => null,
}));

vi.mock('../../stackEnv', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readStackEnv: async () => ({}),
}));

vi.mock('../../../stackHost/activeStack', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getStackFiles: () => ({}),
}));

vi.mock('../hermesProjects', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  syncOverlayAndRecreate: h.recreate,
}));

const project = (): HermesProjectRecord =>
  ({
    id: 'p1',
    name: 'Notes',
    kind: 'host-folder',
    hostPath: h.hub,
    containerPath: '/opt/projects/notes',
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
  }) as HermesProjectRecord;

vi.mock('../hermesProjectStore', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getStoredHermesProject: (id: string) => (id === 'p1' ? project() : null),
  listStoredHermesProjects: () => [project()],
}));

import { removeHermesProjectSource, revealHermesProjectSource } from '../hermesProjectSources';
import { loadSources, writeSourcesYamlToHub } from '../projectSourcesModel';

const spec = (id: string, sourcePath: string): HermesSourceSpec => ({
  id,
  path: sourcePath,
  retrieval: 'files',
  include: ['**/*.md'],
  exclude: [],
});

beforeEach(() => {
  h.hub = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-home-src-hub-'));
  h.home = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-home-src-home-'));
  fs.mkdirSync(path.join(h.home, 'Notes'));
  fs.mkdirSync(path.join(h.hub, 'docs'));
  vi.spyOn(os, 'homedir').mockReturnValue(h.home);
  h.openPath.mockClear();
  h.recreate.mockClear();
  writeSourcesYamlToHub(h.hub, [spec('project', '.'), spec('notes', '~/Notes'), spec('docs', 'docs')]);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(h.hub, { recursive: true, force: true });
  fs.rmSync(h.home, { recursive: true, force: true });
});

describe('a ~/ project source', () => {
  it('Reveal opens the folder under the home folder', async () => {
    expect(await revealHermesProjectSource('p1', 'notes')).toEqual({ success: true });
    expect(h.openPath).toHaveBeenCalledWith(path.join(h.home, 'Notes'));
  });

  it('Remove drops the folder under the home folder from the mounts', async () => {
    const result = await removeHermesProjectSource('p1', 'notes');
    expect(result.success).toBe(true);
    expect(h.recreate).toHaveBeenCalledOnce();
    expect(h.recreate.mock.calls[0]![0]).toMatchObject({ mountLabel: path.join(h.home, 'Notes') });
    expect(loadSources(h.hub).sources.map((row) => row.id)).toEqual(['project', 'docs']);
  });
});

describe('a relative project source', () => {
  it('Reveal opens its folder inside the project', async () => {
    expect(await revealHermesProjectSource('p1', 'docs')).toEqual({ success: true });
    expect(h.openPath).toHaveBeenCalledWith(path.join(h.hub, 'docs'));
  });

  it('Remove leaves the mounts alone, since the project’s own mount covers it', async () => {
    expect((await removeHermesProjectSource('p1', 'docs')).success).toBe(true);
    expect(h.recreate).not.toHaveBeenCalled();
    expect(loadSources(h.hub).sources.map((row) => row.id)).toEqual(['project', 'notes']);
  });
});
