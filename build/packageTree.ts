import fs from 'node:fs';
import path from 'node:path';

/**
 * Dependencies that a package declares but loads only from its bundler plugins, never from the
 * entries the app loads. forge.config.ts and scripts/generate-third-party-notices.mjs skip these
 * edges, so a package stays in the app when another shipped package also depends on it.
 *
 * @sentry/node requires @sentry/bundler-plugins only from its ./vite, ./rollup, ./webpack and
 * ./esbuild entries. That package brings in the Sentry CLI (`sentry`) and oxc-parser.
 * src/__tests__/packageTree.test.ts loads the entries the app uses without them.
 */
export const BUILD_ONLY_DEPENDENCIES: Readonly<Record<string, readonly string[]>> = {
  '@sentry/node': ['@sentry/bundler-plugins'],
};

/** Whether `name` needs `dependency` when the packaged app runs. */
export function isRuntimeDependency(name: string, dependency: string): boolean {
  return !BUILD_ONLY_DEPENDENCIES[name]?.includes(dependency);
}

export interface PackageManifest {
  dependencies?: Record<string, string>;
}

/** The manifest of `node_modules/<packageName>` under `fromDir`, or null when it isn't installed. */
export function readPackageJson(packageName: string, fromDir: string): PackageManifest | null {
  const direct = path.join(fromDir, 'node_modules', ...packageName.split('/'), 'package.json');
  if (!fs.existsSync(direct)) return null;
  return JSON.parse(fs.readFileSync(direct, 'utf8')) as PackageManifest;
}

/**
 * The folder `require('<packageName>')` in the package at `fromDir` resolves to: the nearest
 * node_modules that holds it, going up to `sourceRoot` and no further. Null when none does.
 */
function resolvePackageDir(packageName: string, fromDir: string, sourceRoot: string): string | null {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', ...packageName.split('/'));
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (dir === sourceRoot || path.dirname(dir) === dir) return null;
  }
}

/**
 * The top-level packages to copy: `roots` and every package they need at runtime through
 * `dependencies`. Each dependency is resolved from the package that declares it. One found in that
 * package's own node_modules is followed but not listed, because it is copied with its parent
 * folder. A dependency that isn't installed is listed, so the caller can report it.
 */
export function collectPackageTree(roots: readonly string[], sourceRoot: string): string[] {
  const topLevel = new Set<string>();
  const seen = new Set<string>();
  const queue = roots.map((name) => ({ name, fromDir: sourceRoot }));
  while (queue.length > 0) {
    const { name, fromDir } = queue.shift()!;
    const dir = resolvePackageDir(name, fromDir, sourceRoot);
    if (dir === null || dir === path.join(sourceRoot, 'node_modules', ...name.split('/'))) topLevel.add(name);
    if (dir === null || seen.has(dir)) continue;
    seen.add(dir);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as PackageManifest;
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (isRuntimeDependency(name, dependency)) queue.push({ name: dependency, fromDir: dir });
    }
  }
  return [...topLevel];
}
