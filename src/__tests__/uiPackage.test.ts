import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { namedClasses, styledClasses } from '../../scripts/css-classes.mjs';
import { stylesheets } from '../../scripts/css-spacing.mjs';
import { importSpecifiers } from '../../scripts/import-areas.mjs';

const root = resolve(import.meta.dirname, '../..');
const packageDir = join(root, 'packages', 'ui');
const src = join(packageDir, 'src');

type Manifest = {
  exports: Record<string, string>;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
};
const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as Manifest;

/** The package's own code, without its tests. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}
const imports = sources(src).flatMap((file) =>
  importSpecifiers(readFileSync(file, 'utf8')).map((specifier) => ({ file, specifier })),
);

describe('the UI package', () => {
  it('exports files that exist, and every module in src', () => {
    const targets = Object.values(manifest.exports);
    expect(targets.filter((target) => !existsSync(join(packageDir, target)))).toEqual([]);
    const modules = readdirSync(src).filter((file) => /\.tsx?$/.test(file));
    expect(modules.length).toBeGreaterThan(30);
    expect(modules.filter((file) => !targets.includes(`./src/${file}`))).toEqual([]);
  });

  it('imports nothing from the app and no CSS', () => {
    const outside = imports.filter(
      ({ file, specifier }) =>
        specifier.endsWith('.css') ||
        (specifier.startsWith('.') && relative(src, normalize(join(dirname(file), specifier))).startsWith('..')),
    );
    expect(outside).toEqual([]);
  });

  it('names a file extension in relative imports, which Node needs in the built package', () => {
    expect(imports.filter(({ specifier }) => specifier.startsWith('.') && !specifier.endsWith('.js'))).toEqual([]);
  });

  it('lists every npm package it imports', () => {
    const listed = { ...manifest.dependencies, ...manifest.peerDependencies };
    const missing = imports.filter(({ specifier }) => {
      if (specifier.startsWith('.')) return false;
      const parts = specifier.split('/');
      return !((specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]) in listed);
    });
    expect(missing).toEqual([]);
  });

  it('works without Vite', () => {
    expect(sources(src).filter((file) => readFileSync(file, 'utf8').includes('import.meta'))).toEqual([]);
  });
});

describe("the UI package's styles", () => {
  const css = (dir: string): { file: string; text: string }[] =>
    stylesheets(root, dir).map((file) => ({ file, text: readFileSync(join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '') }));
  const own = css(src);
  const styled = new Set(own.flatMap(({ text }) => [...styledClasses(text).keys()]));

  it('style every wb- class a component renders', () => {
    /** Named for tests and app rules to find; they carry no look. */
    const hooks: string[] = [];
    const rendered = sources(src).flatMap((file) => [...namedClasses(file, readFileSync(file, 'utf8')).names]);
    const missing = [...new Set(rendered)].filter((name) => name.startsWith('wb-') && !styled.has(name));
    expect(missing.sort()).toEqual(hooks);
  });

  it('define every animation they use', () => {
    const all = own.map(({ text }) => text).join('\n');
    const used = [...all.matchAll(/animation(?:-name)?:\s*(wb-[\w-]+)/g)].map((match) => match[1]);
    expect(used.filter((name) => !all.includes(`@keyframes ${name}`))).toEqual([]);
  });

  it('are the only rules for their classes: an app rule names a class of its own too', () => {
    const app = css(join(root, 'src')).flatMap(({ file, text }) =>
      [...text.matchAll(/([^{};]+)\{/g)]
        // Commas between selectors, not the ones inside `:is(…)`.
        .flatMap((match) => match[1].split(/,(?![^()]*\))/))
        .filter((selector) => {
          const classes = [...selector.matchAll(/\.([\w-]+)/g)].map((match) => match[1]);
          return classes.length > 0 && classes.every((name) => name.startsWith('wb-') && styled.has(name));
        })
        .map((selector) => `${file}: ${selector.trim()}`),
    );
    expect(app).toEqual([]);
  });
});

describe("the UI package's README", () => {
  const readme = readFileSync(join(packageDir, 'README.md'), 'utf8');
  const section = (title: string): string => readme.split(`\n## ${title}\n`)[1].split('\n## ')[0];

  it('lists every entry and no other', () => {
    const listed = [...section('Entries').matchAll(/^\| `([\w-]+)` \|/gm)].map((match) => match[1]);
    const entries = Object.keys(manifest.exports).filter((entry) => !entry.endsWith('.css'));
    expect(listed.sort()).toEqual(entries.map((entry) => entry.slice(2)).sort());
  });

  it('lists names the entries export', async () => {
    const rows = [...section('Entries').matchAll(/^\| `([\w-]+)` \| (.+) \|$/gm)].filter(([, entry]) => entry !== 'testing');
    for (const [, entry, names] of rows) {
      const module = (await import(join(packageDir, manifest.exports[`./${entry}`]))) as Record<string, unknown>;
      expect([...names.matchAll(/`(\w+)`/g)].map((match) => match[1]).sort(), entry).toEqual(Object.keys(module).sort());
    }
  });

  it('lists class names the stylesheets or components have', () => {
    const files = [...sources(src), ...stylesheets(root, src).map((file) => join(root, file))].map((file) => readFileSync(file, 'utf8')).join('\n');
    const names = [...section('Class names').matchAll(/`(wb-[\w-]+)`/g)].map((match) => match[1]);
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((name) => !new RegExp(`${name}(?![\\w-])`).test(files))).toEqual([]);
  });
});
