import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importSpecifiers } from '../../scripts/import-areas.mjs';

const root = resolve(import.meta.dirname, '../..');
const packageDir = join(root, 'packages', 'circles');

type Manifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};
const read = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf8')) as Manifest;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** npm packages the package's own code imports, by package name. */
function npmImports(): string[] {
  const names = new Set<string>();
  for (const file of sources(join(packageDir, 'src'))) {
    for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
      if (specifier.startsWith('.') || specifier.startsWith('node:') || specifier.startsWith('@boundary/circles')) continue;
      const parts = specifier.split('/');
      const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      if (!builtinModules.includes(name)) names.add(name);
    }
  }
  return [...names].sort();
}

describe('the Circles package', () => {
  it('every bare import in the package is a peer dependency', () => {
    const peers = Object.keys(read(join(packageDir, 'package.json')).peerDependencies ?? {});
    expect(npmImports().filter((name) => !peers.includes(name))).toEqual([]);
  });

  it("each peer's range is the app's", () => {
    const app = read(join(root, 'package.json'));
    const peers = read(join(packageDir, 'package.json')).peerDependencies ?? {};
    expect(Object.keys(peers).length).toBeGreaterThan(0);
    for (const [name, range] of Object.entries(peers)) {
      expect(app.dependencies?.[name] ?? app.devDependencies?.[name], name).toBe(range);
    }
  });
});
