/**
 * Builds dist/, the folder to pack and publish: compiled JavaScript with declarations, the
 * stylesheets, the README, changelog and license, and a package.json whose exports point at them.
 * The package.json beside src/ exports the TypeScript source, for this repository.
 *
 *   bun run --cwd packages/ui build
 */
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

rmSync(dist, { recursive: true, force: true });
execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json')], { stdio: 'inherit' });
cpSync(join(root, 'src'), dist, {
  recursive: true,
  filter: (path) => !path.includes('__tests__') && !/\.tsx?$/.test(path),
});
for (const file of ['README.md', 'CHANGELOG.md']) cpSync(join(root, file), join(dist, file));
cpSync(resolve(root, '../../LICENSE'), join(dist, 'LICENSE'));

// The source folder stays private, so it can't be published by mistake.
const { scripts: _scripts, private: _private, ...manifest } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
manifest.exports = Object.fromEntries(
  Object.entries(manifest.exports).map(([entry, source]) => {
    const built = source.replace('./src/', './');
    if (built.endsWith('.css')) return [entry, built];
    const base = built.replace(/\.tsx?$/, '');
    return [entry, { types: `${base}.d.ts`, import: `${base}.js` }];
  }),
);
manifest.publishConfig = { access: 'public' };
writeFileSync(join(dist, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
