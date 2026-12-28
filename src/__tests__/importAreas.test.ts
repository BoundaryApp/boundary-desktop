import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  alwaysAllowed,
  areaOf,
  entryOnlyViolations,
  entryViolations,
  forbiddenReason,
  hostSourceViolations,
  hostViolations,
  importGraph,
  importSpecifiers,
  isHostFile,
  leavesArea,
  packageViolations,
} from '../../scripts/import-areas.mjs';

describe('areaOf', () => {
  it('names experiments, services, UI folders and the shared layers', () => {
    expect(areaOf('src/main/services/demo/ops.ts')).toBe('main:demo');
    expect(areaOf('src/main/services/windows.ts')).toBe('main:services-root');
    expect(areaOf('src/main/ipc.ts')).toBe('main:core');
    expect(areaOf('src/renderer/product/chat/Thread.tsx')).toBe('ui:chat');
    expect(areaOf('src/renderer/product/ProductApp.tsx')).toBe('ui:shell');
    expect(areaOf('packages/ui/src/button.tsx')).toBe('ui:components');
    expect(areaOf('packages/ui/src/lib/error-text.ts')).toBe('ui:components');
    expect(areaOf('packages/ui/package.json')).toBeNull();
    expect(areaOf('src/renderer/onboarding/Step.tsx')).toBe('renderer:core');
    expect(areaOf('src/index.css')).toBe('renderer:core');
    expect(areaOf('src/preloadIpc.ts')).toBe('preload');
    expect(areaOf('src/shared/types/addons.ts')).toBe('shared');
    expect(areaOf('src/shared/circles/types.ts')).toBe('shared');
    expect(areaOf('src/shared/hexKeys.ts')).toBe('shared');
    expect(areaOf('scripts/x.mjs')).toBeNull();
  });
});

describe('importSpecifiers', () => {
  it('finds static, type, re-export, side-effect and dynamic imports', () => {
    const source = [
      "import { a } from './a';",
      "import type { B } from '../b';",
      "export { c } from './c';",
      "export * from './d';",
      "import './e.css';",
      "const f = await import('./f');",
      'import {',
      '  g,',
      "} from './g';",
    ].join('\n');
    expect(importSpecifiers(source)).toEqual(['./a', '../b', './c', './d', './e.css', './f', './g']);
  });
});

describe('importGraph', () => {
  const tree: Record<string, string> = {
    'src/main/services/demo/net.ts': "import { x } from './ops';\nimport { log } from '../../log';",
    'src/main/services/demo/ops.ts': "import { t } from '../../../shared/types';",
    'src/main/log.ts': "import 'node:fs';",
    'src/shared/types.ts': '',
    'src/renderer/product/chat/A.tsx': "import { missing } from './nowhere';",
  };
  const read = (path: string) => tree[path];
  const isFile = (path: string) => path in tree;

  it('keys cross-area imports by area pair and skips package imports', () => {
    const { edges, unresolved } = importGraph(Object.keys(tree), read, isFile);
    expect([...edges.keys()].sort()).toEqual(['main:demo -> main:core', 'main:demo -> shared']);
    expect(edges.get('main:demo -> main:core')).toEqual([
      { from: 'src/main/services/demo/net.ts', to: 'src/main/log.ts' },
    ]);
    expect(unresolved).toEqual([{ from: 'src/renderer/product/chat/A.tsx', specifier: './nowhere' }]);
  });

  it('resolves a .js specifier to the TypeScript file it is built from', () => {
    const files: Record<string, string> = { 'packages/ui/src/a.tsx': "import { b } from './b.js';", 'packages/ui/src/b.ts': '' };
    const { imports, unresolved } = importGraph(Object.keys(files), (path) => files[path], (path) => path in files);
    expect(unresolved).toEqual([]);
    expect(imports.get('packages/ui/src/a.tsx')).toEqual(['packages/ui/src/b.ts']);
  });

  it('finds where a process entry leaves its area, following imports inside it', () => {
    const { imports } = importGraph(Object.keys(tree), read, isFile);
    expect(leavesArea('src/main/services/demo/ops.ts', imports)).toEqual([]);
    expect(leavesArea('src/main/services/demo/net.ts', imports)).toEqual([
      { from: 'src/main/services/demo/net.ts', to: 'src/main/log.ts' },
    ]);
  });
});

describe('edge rules', () => {
  it('forbids imports across the process line and into experiments', () => {
    expect(forbiddenReason('ui:chat -> main:demo')).toMatch(/IPC/);
    expect(forbiddenReason('main:core -> renderer:core')).toMatch(/IPC/);
    expect(forbiddenReason('main:core -> exp:demo')).toMatch(/experiments/);
    expect(forbiddenReason('shared -> main:core')).toMatch(/shared/);
    expect(forbiddenReason('preload -> main:core')).toMatch(/preload/);
    expect(forbiddenReason('exp:demo -> main:demo')).toBeNull();
    expect(forbiddenReason('exp:demo -> exp:other')).toBeNull();
    expect(forbiddenReason('main:demo -> main:addons')).toBeNull();
  });

  it('lets any area import shared code and renderer code import the design system', () => {
    expect(alwaysAllowed('main:demo -> shared')).toBe(true);
    expect(alwaysAllowed('ui:chat -> ui:components')).toBe(true);
    expect(alwaysAllowed('exp:demo -> ui:components')).toBe(true);
    expect(alwaysAllowed('ui:chat -> ui:circles')).toBe(false);
  });

  it('treats shared:circles as shared code', () => {
    expect(alwaysAllowed('ui:chat -> shared:circles')).toBe(true);
    expect(alwaysAllowed('main:core -> shared:circles')).toBe(true);
    expect(alwaysAllowed('shared -> shared:circles')).toBe(true);
    expect(forbiddenReason('shared:circles -> main:demo')).toBe('shared code may only import shared code');
    expect(forbiddenReason('shared:circles -> shared')).toBeNull();
  });

  it('lets a closed process entry reach shared:circles', () => {
    const tree: Record<string, string> = {
      'packages/circles/src/main/net.ts': "import { x } from '../shared';",
      'packages/circles/src/shared/index.ts': "export * from './types';",
      'packages/circles/src/shared/types.ts': '',
    };
    const { imports } = importGraph(Object.keys(tree), (p) => tree[p], (p) => p in tree);
    expect(leavesArea('packages/circles/src/main/net.ts', imports)).toEqual([]);
  });

  it('reports imports into shared:circles that skip its entry', () => {
    const tree: Record<string, string> = {
      'packages/circles/src/main/a.ts': "import { t } from '../shared/types';",
      'packages/circles/src/main/b.ts': "import { t } from '../shared';",
      'packages/circles/src/shared/index.ts': '',
      'packages/circles/src/shared/types.ts': '',
    };
    const { edges } = importGraph(Object.keys(tree), (p) => tree[p], (p) => p in tree);
    expect(entryViolations(edges, { 'shared:circles': ['packages/circles/src/shared/index.ts'] })).toEqual([
      { from: 'packages/circles/src/main/a.ts', to: 'packages/circles/src/shared/types.ts' },
    ]);
  });
});

describe('host files', () => {
  it('are the files under the main and renderer host folders, and the two preload host files', () => {
    expect(isHostFile('src/main/host/log.ts')).toBe(true);
    expect(isHostFile('src/renderer/host/window.ts')).toBe(true);
    expect(isHostFile('src/preloadExperiments.ts')).toBe(true);
    expect(isHostFile('src/preloadHost.ts')).toBe(true);
    expect(isHostFile('src/main/ipc.ts')).toBe(false);
    expect(isHostFile('src/preloadIpc.ts')).toBe(false);
  });

  const tree: Record<string, string> = {
    'src/main/services/demo/a.ts': "import { log } from '../../host/log';",
    'src/main/host/log.ts':
      "export { persistDebugLog } from '../persistDebugLog';\nexport { x } from '../services/secrets/x';",
    'src/main/host/bad.ts': "export { y } from '../../renderer/y';",
    'src/main/persistDebugLog.ts': '',
    'src/main/services/secrets/x.ts': '',
    'src/renderer/y.ts': '',
    'src/main/services/demo/wrongSide.ts': "import { w } from '../../../renderer/host/window';",
    'src/renderer/host/window.ts': '',
  };
  const read = (path: string) => tree[path];
  const isFile = (path: string) => path in tree;

  it('add no edge when imported, but stay in the file import list', () => {
    const { edges, imports } = importGraph(Object.keys(tree), read, isFile);
    expect(edges.has('main:demo -> main:core')).toBe(false);
    expect(imports.get('src/main/services/demo/a.ts')).toContain('src/main/host/log.ts');
  });

  it('keep process-line edges when imported from the other process', () => {
    const { edges } = importGraph(Object.keys(tree), read, isFile);
    expect(edges.get('main:demo -> renderer:core')).toEqual([
      { from: 'src/main/services/demo/wrongSide.ts', to: 'src/renderer/host/window.ts' },
    ]);
  });

  it('add no edge for their own imports in the same process, but keep process-line edges', () => {
    const { edges } = importGraph(Object.keys(tree), read, isFile);
    expect(edges.has('main:core -> main:secrets')).toBe(false);
    expect(edges.get('main:core -> renderer:core')).toEqual([
      { from: 'src/main/host/bad.ts', to: 'src/renderer/y.ts' },
    ]);
  });

  it('host clients may not import core areas except through host files', () => {
    const imp = {
      from: 'src/main/services/demo/a.ts',
      to: 'src/main/ipc.ts',
    };
    const edges = new Map([
      ['main:demo -> main:core', [imp]],
      ['main:assistant -> main:core', [{ from: 'src/main/services/assistant/b.ts', to: 'src/main/ipc.ts' }]],
    ]);
    const isClient = (area: string) => area === 'main:demo';
    expect(hostViolations(edges, isClient, new Set(['main:core']))).toEqual([imp]);
    expect(hostViolations(edges, () => false, new Set(['main:core']))).toEqual([]);
  });

  it('areas with entries are only imported through them', () => {
    const inside = {
      from: 'src/main/ipc.ts',
      to: 'src/main/services/demo/ops.ts',
    };
    const entry = {
      from: 'src/main/ipc.ts',
      to: 'src/main/services/demo/index.ts',
    };
    const edges = new Map([['main:core -> main:demo', [inside, entry]]]);
    const entries = { 'main:demo': ['src/main/services/demo/index.ts'] };
    expect(entryViolations(edges, entries)).toEqual([inside]);
    expect(entryViolations(edges, {})).toEqual([]);
  });

  it('import only core areas, shared code, other host files and named feature files', () => {
    const core = new Set(['main:core', 'main:secrets', 'renderer:core']);
    const imports = new Map([
      [
        'src/main/host/log.ts',
        ['src/main/persistDebugLog.ts', 'src/main/services/secrets/x.ts', 'src/shared/utils/slug.ts', 'src/main/host/ipc.ts'],
      ],
      ['src/renderer/host/agent.ts', ['src/renderer/product/chat/runningTurns.ts']],
      ['src/renderer/host/navigation.ts', ['src/renderer/product/inference/inferenceNavigation.ts']],
      ['src/main/services/demo/a.ts', ['src/main/services/inference/b.ts']],
    ]);
    const named = ['src/renderer/product/inference/inferenceNavigation.ts', 'src/renderer/product/gone.ts'];
    expect(hostSourceViolations(imports, core, named)).toEqual({
      outside: [{ from: 'src/renderer/host/agent.ts', to: 'src/renderer/product/chat/runningTurns.ts' }],
      unused: ['src/renderer/product/gone.ts'],
    });
  });

  it('read the quit state from a file that imports nothing, since quit.ts loads the registry', () => {
    const root = resolve(__dirname, '../..');
    expect(readFileSync(join(root, 'src/main/quitState.ts'), 'utf8')).not.toMatch(/^import\b|\bfrom\s*'/m);
    expect(readFileSync(join(root, 'src/main/host/restart.ts'), 'utf8')).not.toContain("'../quit'");
  });

  it('never import the experiment registries at runtime', () => {
    const root = resolve(__dirname, '../..');
    for (const dir of ['src/main/host', 'src/renderer/host']) {
      const abs = join(root, dir);
      if (!existsSync(abs)) continue;
      for (const name of readdirSync(abs)) {
        const source = readFileSync(join(abs, name), 'utf8');
        // Whole statements, so a multi-line `export type { … } from` counts as type-only.
        const runtime = [...source.matchAll(/\b(?:import|export)\s+(type\s)?[^;]*?from\s*'\.\.\/experiments'/g)].filter(
          (match) => match[1] === undefined,
        );
        expect(runtime, `${dir}/${name}`).toEqual([]);
      }
    }
  });
});

describe('entry-only areas', () => {
  const imp = (to: string, from = 'src/features/a/renderer/x.ts') => ({ from, to });
  const shared = imp('src/shared/x.ts');
  const component = imp('packages/ui/src/button.tsx');
  const entry = imp('src/features/b/shared/index.ts');
  const inner = imp('src/features/b/shared/inner.ts');
  const exception = imp('src/main/services/inference/one.ts', 'src/features/a/main/y.ts');
  const chat = imp('src/renderer/product/chat/two.ts');
  const edges = new Map([
    ['exp:a -> shared', [shared]],
    ['exp:a -> ui:components', [component]],
    ['exp:a -> exp:b', [entry, inner]],
    ['exp:a -> main:inference', [exception]],
    ['exp:a -> ui:chat', [chat]],
    ['exp:c -> ui:chat', [imp('src/renderer/product/chat/three.ts', 'src/features/c/renderer/z.ts')]],
  ]);
  const entries = { 'exp:b': ['src/features/b/shared/index.ts'] };

  it('allow only entries, shared code, components and named exceptions', () => {
    expect(entryOnlyViolations(edges, 'exp:a', entries, ['src/main/services/inference/one.ts'])).toEqual({
      outside: [inner, chat],
      unused: [],
    });
  });

  it('report an exception no import uses', () => {
    const exceptions = ['src/main/services/inference/one.ts', 'src/main/services/assistant/gone.ts'];
    expect(entryOnlyViolations(edges, 'exp:a', entries, exceptions).unused).toEqual([
      'src/main/services/assistant/gone.ts',
    ]);
  });

  it('ignore other areas', () => {
    const { outside } = entryOnlyViolations(edges, 'exp:a', entries, []);
    expect(outside.some(({ from }) => from.startsWith('src/features/c/'))).toBe(false);
  });

  it('an exception does not lift an entry rule', () => {
    const store = imp('src/main/services/demo/store.ts', 'src/features/a/main/y.ts');
    const demo = new Map([['exp:a -> main:demo', [store]]]);
    const demoEntries = { 'main:demo': ['src/main/services/demo/index.ts'] };
    expect(entryOnlyViolations(demo, 'exp:a', demoEntries, [store.to]).outside).toEqual([]);
    expect(entryViolations(demo, demoEntries)).toEqual([store]);
  });
});

describe('packages', () => {
  const packages = { '@boundary/circles/shared': 'packages/circles/src/shared/index.ts' };
  const roots = { 'packages/circles/': '@boundary/circles' };

  it('maps a package folder to its areas', () => {
    expect(areaOf('packages/circles/src/shared/types.ts')).toBe('shared:circles');
    expect(areaOf('packages/circles/src/main/circlesService.ts')).toBe('main:circles');
    expect(areaOf('packages/other/x.ts')).toBeNull();
  });

  it('resolves a package import by name through its exports', () => {
    const tree: Record<string, string> = {
      'src/renderer/product/x/a.ts':
        "import { a } from '@boundary/circles/shared';\nimport { b } from '@boundary/circles/nope';\nimport React from 'react';",
      'packages/circles/src/shared/index.ts': '',
    };
    const { edges, named, unresolved } = importGraph(Object.keys(tree), (p) => tree[p], (p) => p in tree, packages);
    expect(edges.get('ui:x -> shared:circles')).toEqual([
      { from: 'src/renderer/product/x/a.ts', to: 'packages/circles/src/shared/index.ts' },
    ]);
    expect(named.has('src/renderer/product/x/a.ts -> packages/circles/src/shared/index.ts')).toBe(true);
    expect(unresolved).toEqual([{ from: 'src/renderer/product/x/a.ts', specifier: '@boundary/circles/nope' }]);
  });

  it('fails a package file that imports the app', () => {
    const imports = new Map([['packages/circles/src/shared/a.ts', ['src/shared/utils/slug.ts']]]);
    const found = packageViolations(imports, new Set(), roots);
    expect(found).toHaveLength(1);
    expect(found[0].reason).toContain('imports nothing from the app');
  });

  it('lets package files import each other', () => {
    const imports = new Map([['packages/circles/src/main/a.ts', ['packages/circles/src/shared/index.ts']]]);
    expect(packageViolations(imports, new Set(), roots)).toEqual([]);
  });

  it('fails an app file that imports the package by path, not by name', () => {
    const imports = new Map([['src/main/index.ts', ['packages/circles/src/shared/index.ts']]]);
    const found = packageViolations(imports, new Set(), roots);
    expect(found).toHaveLength(1);
    expect(found[0].reason).toContain('use @boundary/circles');
    const named = new Set(['src/main/index.ts -> packages/circles/src/shared/index.ts']);
    expect(packageViolations(imports, named, roots)).toEqual([]);
  });
});
