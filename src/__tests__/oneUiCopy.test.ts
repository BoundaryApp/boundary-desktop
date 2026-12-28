import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { oneUiCopy } from '../../build/oneUiCopy';

const ui = resolve(import.meta.dirname, '../../packages/ui/src');
const marker = readFileSync(join(ui, 'lib/copy-marker.ts'), 'utf8');
const sheetHeader = readFileSync(join(ui, 'styles.css'), 'utf8').split('\n')[0];

/** A small package with the real one's markers, and the modules that carry them. */
const uiPackage = (at: string): Record<string, string> => ({
  [`${at}/package.json`]: JSON.stringify({
    name: '@boundaryapp/ui',
    type: 'module',
    sideEffects: ['**/*.css', '**/copy-marker.*'],
    exports: { './use-dismiss': './use-dismiss.ts', './styles.css': './styles.css' },
  }),
  [`${at}/copy-marker.ts`]: marker,
  [`${at}/use-dismiss.ts`]: `import './copy-marker.ts';\nexport const open = new Set(['${at}']);\n`,
  [`${at}/styles.css`]: `${sheetHeader}\n:root { --a: 1; }\n`,
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const app = 'node_modules/@boundaryapp/ui';
const nested = 'node_modules/addon/node_modules/@boundaryapp/ui';
const addon = (source: string): Record<string, string> => ({
  'node_modules/addon/package.json': JSON.stringify({ name: 'addon', type: 'module', main: './index.js' }),
  'node_modules/addon/index.js': source,
});

/** Rewrites each stylesheet before the check sees it, as Tailwind's plugin does. */
const inlined = { name: 'inlined', enforce: 'pre' as const, transform: (_css: string, id: string) => (id.endsWith('.css') ? '.a { color: red; }' : null) };

async function bundle(files: Record<string, string>, dedupe: string[] = [], external: string[] = []): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'one-ui-copy-'));
  dirs.push(root);
  const page = { 'index.html': '<script type="module" src="/main.js"></script>', 'package.json': '{"type":"module"}' };
  for (const [name, text] of Object.entries({ ...page, ...files })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  await build({ root, configFile: false, logLevel: 'silent', plugins: [inlined, oneUiCopy()], resolve: { dedupe }, build: { outDir: 'out', rolldownOptions: { external } } });
}

const main = "import { open } from '@boundaryapp/ui/use-dismiss';\nimport './app.css';\nimport { addon } from 'addon';\nconsole.log(open, addon);\n";
const usesUi = "import { open } from '@boundaryapp/ui/use-dismiss';\nexport const addon = open;\n";
const shared = { ...uiPackage(app), 'main.js': main, 'app.css': '@import "@boundaryapp/ui/styles.css";\n' };

describe('a build with @boundaryapp/ui', () => {
  it('passes with one copy, used by the app and another package', async () => {
    await expect(bundle({ ...shared, ...addon(usesUi) })).resolves.toBeUndefined();
  });

  it('fails on a second copy of the code', async () => {
    await expect(bundle({ ...shared, ...uiPackage(nested), ...addon(usesUi) })).rejects.toThrow(/2 copies of @boundaryapp\/ui/);
  });

  it('fails on a second stylesheet, imported from JavaScript or from another stylesheet', async () => {
    const fromJs = addon("import '@boundaryapp/ui/styles.css';\nexport const addon = 1;\n");
    await expect(bundle({ ...shared, ...uiPackage(nested), ...fromJs })).rejects.toThrow(/2 copies of @boundaryapp\/ui/);
    const fromCss = {
      ...addon('export const addon = 1;\n'),
      'node_modules/addon/addon.css': '@import "@boundaryapp/ui/styles.css";\n',
      'app.css': '@import "@boundaryapp/ui/styles.css";\n@import "addon/addon.css";\n',
    };
    await expect(bundle({ ...shared, ...uiPackage(nested), ...fromCss })).rejects.toThrow(/2 copies of @boundaryapp\/ui/);
  });

  it('gives a nested copy up for the one the app has, with resolve.dedupe', async () => {
    await expect(bundle({ ...shared, ...uiPackage(nested), ...addon(usesUi) }, ['@boundaryapp/ui'])).resolves.toBeUndefined();
  });

  it.each(['use-dismiss.ts', 'ownerDocument.tsx'])('fails on a second copy of only %s, built into another package', async (file) => {
    const copy = (at: string): Record<string, string> =>
      Object.fromEntries(['use-dismiss.ts', 'ownerDocument.tsx', 'lib/copy-marker.ts'].map((name) => [`${at}/${name}`, readFileSync(join(ui, name), 'utf8')]));
    const entry = file.replace(/tsx?$/, 'js');
    const both = `import * as a from './a/${entry}';\nimport * as b from './b/${entry}';\nconsole.log(a, b);\n`;
    const files = { ...copy('a'), ...copy('b'), 'main.ts': both, 'main.js': "import './main.ts';\n" };
    await expect(bundle(files, [], ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime'])).rejects.toThrow(/2 copies of @boundaryapp\/ui/);
  });
});
