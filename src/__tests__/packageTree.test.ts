import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { circlesNetworkExternals, mainExternals } from '../../build/externals';
import { BUILD_ONLY_DEPENDENCIES, collectPackageTree, readPackageJson } from '../../build/packageTree';

const projectRoot = process.cwd();
const nodeModules = path.join(projectRoot, 'node_modules');
const shipped = collectPackageTree([...mainExternals, ...circlesNetworkExternals], projectRoot);

/** The package in node_modules that holds `file`. */
function packageOf(file: string): string {
  const parts = path.relative(nodeModules, file).split(path.sep);
  return parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/');
}

/**
 * Follows every literal `require()` and `import()` from `entries`, including ones inside functions
 * that loading the entry wouldn't run. Returns the packages reached and the requests that don't
 * resolve.
 */
function requiredPackages(entries: string[]): { packages: string[]; unresolved: string[] } {
  const seen = new Set<string>();
  const unresolved: string[] = [];
  const queue = entries.map((entry) => path.join(nodeModules, entry));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.c?js$/.test(file)) continue;
    const source = fs.readFileSync(file, 'utf8').replace(/^\s*(\/\/|\/?\*).*$/gm, '');
    for (const [, request] of source.matchAll(/\b(?:require|require\.resolve|import)\(\s*['"]([\w@./:-]+)['"]\s*\)/g)) {
      if (request === 'electron' || isBuiltin(request)) continue;
      try {
        queue.push(createRequire(file).resolve(request));
      } catch {
        unresolved.push(`${path.relative(nodeModules, file)}: ${request}`);
      }
    }
  }
  return { packages: [...new Set([...seen].map(packageOf))].sort(), unresolved };
}

describe('the packages copied into the packaged app', () => {
  it("leaves out Sentry's bundler plugins, its CLI and their parser", () => {
    const buildOnly = ['@sentry/bundler-plugins', 'sentry', 'oxc-parser'];
    expect(shipped.filter((name) => buildOnly.includes(name))).toEqual([]);
  });

  it('holds every package the Sentry entries in main and the injected preload can require', () => {
    const { packages, unresolved } = requiredPackages([
      '@sentry/electron/main/index.js',
      '@sentry/electron/preload/default.js',
      // Loaded by path when Sentry registers its loader hooks.
      '@sentry/server-runtime-injection/build/cjs/hook.js',
    ]);
    expect(unresolved).toEqual([]);
    // Proves the walk got past the first package.
    expect(packages).toEqual(expect.arrayContaining(['@sentry/core', '@sentry/node', '@sentry/server-utils']));
    expect(packages.filter((name) => !shipped.includes(name))).toEqual([]);
  });

  it('leaves out packages that only development dependencies resolve to', () => {
    // @grpc/proto-loader has its own yargs 17. The top-level one is for the deb and rpm makers.
    const manifest = readPackageJson('yargs', path.join(nodeModules, '@grpc/proto-loader'));
    expect(manifest).not.toBeNull();
    expect(shipped).toContain('@grpc/proto-loader');
    expect(shipped).not.toContain('yargs');
  });

  it('skips only dependencies the installed packages still declare', () => {
    for (const [name, skipped] of Object.entries(BUILD_ONLY_DEPENDENCIES)) {
      expect(Object.keys(readPackageJson(name, projectRoot)?.dependencies ?? {})).toEqual(
        expect.arrayContaining([...skipped]),
      );
    }
  });
});

describe('collectPackageTree', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'package-tree-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Installs `name` at the top level, or in the node_modules of the package at `parents`. */
  function install(name: string, dependencies: string[] = [], parents: string[] = [], base = root) {
    const dir = path.join(base, ...[...parents, name].flatMap((part) => ['node_modules', part]));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: Object.fromEntries(dependencies.map((dependency) => [dependency, '*'])) }),
    );
  }

  it('follows dependencies and leaves out a build-only one with its own tree', () => {
    install('@sentry/node', ['@sentry/core', '@sentry/bundler-plugins']);
    install('@sentry/core');
    install('@sentry/bundler-plugins', ['glob']);
    install('glob');
    expect(collectPackageTree(['@sentry/node'], root)).toEqual(['@sentry/node', '@sentry/core']);
  });

  it('keeps a build-only package, or one under it, that another shipped package needs', () => {
    install('@sentry/node', ['@sentry/bundler-plugins']);
    install('@sentry/bundler-plugins', ['glob']);
    install('glob');
    install('needs-glob', ['glob']);
    install('needs-plugins', ['@sentry/bundler-plugins']);
    expect(collectPackageTree(['@sentry/node', 'needs-glob'], root).sort()).toEqual([
      '@sentry/node',
      'glob',
      'needs-glob',
    ]);
    expect(collectPackageTree(['@sentry/node', 'needs-plugins'], root)).toContain('@sentry/bundler-plugins');
  });

  it('leaves out a top-level package when the dependency resolves to a nested copy', () => {
    install('proto-loader', ['yargs']);
    install('yargs', ['cliui-old'], ['proto-loader']);
    install('cliui-old', [], ['proto-loader', 'yargs']);
    install('yargs', ['cliui-new']);
    install('cliui-new');
    expect(collectPackageTree(['proto-loader'], root)).toEqual(['proto-loader']);
  });

  it('keeps a top-level package that only a nested package needs', () => {
    install('proto-loader', ['yargs']);
    install('yargs', ['cliui', 'y18n'], ['proto-loader']);
    install('cliui', ['strip-ansi'], ['proto-loader', 'yargs']);
    install('yargs');
    install('y18n');
    install('strip-ansi');
    expect(collectPackageTree(['proto-loader'], root).sort()).toEqual(['proto-loader', 'strip-ansi', 'y18n']);
  });

  it('keeps a top-level package that one package needs when another has a nested copy of it', () => {
    install('nests', ['ansi']);
    install('ansi', ['old-only'], ['nests']);
    install('hoists', ['ansi']);
    install('ansi', ['new-only']);
    install('old-only');
    install('new-only');
    expect(collectPackageTree(['nests', 'hoists'], root).sort()).toEqual([
      'ansi',
      'hoists',
      'nests',
      'new-only',
      'old-only',
    ]);
  });

  it('skips a build-only dependency of a nested package', () => {
    install('parent', ['@sentry/node']);
    install('@sentry/node', ['@sentry/core', '@sentry/bundler-plugins'], ['parent']);
    install('@sentry/core');
    install('@sentry/bundler-plugins');
    expect(collectPackageTree(['parent'], root)).toEqual(['parent', '@sentry/core']);
  });

  it('names a nested package dependency that is not installed under the project', () => {
    // Node would find this one above the project, where the build doesn't copy from.
    const project = path.join(root, 'project');
    install('absent');
    install('parent', ['nested'], [], project);
    install('nested', ['absent'], ['parent'], project);
    expect(collectPackageTree(['parent'], project)).toEqual(['parent', 'absent']);
  });

  it('names a dependency that is not installed, so the build can report it', () => {
    install('parent', ['absent']);
    expect(collectPackageTree(['parent'], root)).toEqual(['parent', 'absent']);
  });
});
