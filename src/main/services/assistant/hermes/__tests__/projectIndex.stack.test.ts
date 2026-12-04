/**
 * Stack contract: Boundary's project indexer and the stack's (`scripts/lib/project_sources.py`)
 * list the same files and agree on who owns INDEX.md. When they differ, each side sees the
 * other's index as stale and rewrites it. Boundary writes an index for a hub whose extra source
 * is a stack checkout, then the stack's own `catalog_is_fresh` and `index_kind` read it. Needs
 * the stack's checkout and `python3`, not a running stack.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultStackRoot } from '../../__tests__/stackHarness';
import { indexKind, loadSources, writeIndex, writeSourcesYamlToHub } from '../projectSourcesModel';

const root = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();
const lib = root ? path.join(root, 'scripts', 'lib') : '';
const indexer = lib ? path.join(lib, 'project_sources.py') : '';
// Stacks before the stack-checkout prune walk data/ and node_modules, so they can't agree.
const hasIndexer = !!indexer && fs.existsSync(indexer) && fs.readFileSync(indexer, 'utf8').includes('def index_kind(');

const temps: string[] = [];
function tmpDir(prefix: string): string {
  // Real path: macOS's tmpdir is a symlink, and the stack resolves source roots with resolve().
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function stackSays(hub: string): { fresh: boolean; kind: string } {
  const program = [
    'import json, sys',
    'from pathlib import Path',
    `sys.path.insert(0, ${JSON.stringify(lib)})`,
    'import project_sources as ps',
    'hub = Path(sys.argv[1])',
    'print(json.dumps({"fresh": ps.catalog_is_fresh(hub), "kind": ps.index_kind(hub)}))',
  ].join('\n');
  return JSON.parse(execFileSync('python3', ['-I', '-c', program, hub], { encoding: 'utf8' })) as {
    fresh: boolean;
    kind: string;
  };
}

describe.skipIf(!hasIndexer)('project indexes agree with the stack indexer', () => {
  it('lists the same files for a hub with node_modules and a stack checkout as a source', async () => {
    const hub = tmpDir('bd-stackidx-hub-');
    const checkout = tmpDir('bd-stackidx-checkout-');
    fs.writeFileSync(path.join(checkout, 'docker-compose.yml'), 'services: {}\n');
    fs.mkdirSync(path.join(checkout, 'data', 'hermes', 'cron'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'data', 'hermes', 'cron', 'out.md'), '# Cron output\n');
    fs.mkdirSync(path.join(checkout, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'docs', 'guide.md'), '# Guide\n');
    fs.mkdirSync(path.join(hub, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(hub, 'node_modules', 'pkg', 'notes.md'), '# Package\n');
    fs.writeFileSync(path.join(hub, 'notes.md'), '# Notes\n');
    writeSourcesYamlToHub(hub, [
      { id: 'project', path: '.', retrieval: 'files', include: ['**/*.md'], exclude: [] },
      { id: 'stack', path: checkout, retrieval: 'files', include: ['**/*.md'], exclude: [] },
    ]);

    expect(stackSays(hub)).toEqual({ fresh: false, kind: 'generated' });
    const loaded = loadSources(hub);
    await writeIndex(hub, loaded.sources, loaded.explicit);
    expect(stackSays(hub)).toEqual({ fresh: true, kind: 'generated' });
    expect(fs.readFileSync(path.join(hub, 'INDEX.md'), 'utf8')).not.toContain('Cron output');
  });

  it('agrees on a hand-written INDEX.md', () => {
    const hub = tmpDir('bd-stackidx-hand-');
    fs.writeFileSync(path.join(hub, 'sources.yaml'), 'version: 1\n');
    fs.writeFileSync(path.join(hub, 'INDEX.md'), '# My map\n');
    expect(indexKind(hub)).toBe('hand-written');
    expect(stackSays(hub).kind).toBe('hand-written');
  });
});
