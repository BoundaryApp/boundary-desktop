/**
 * Checks that every package named in build/externals.ts is inside the packaged app's app.asar.
 * The Vite builds leave these packages out of the bundle, so a packaged app without one fails
 * only when it loads it at runtime; Test Build's smoke launches skip Circles and never run on
 * macOS, so this is the check that covers them.
 *
 * Usage: bun scripts/check-packaged-externals.mjs [app.asar ...]
 * With no paths, checks every app.asar under out/ outside out/make/.
 */
import { statFile } from '@electron/asar';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { circlesNetworkExternals, mainExternals } from '../build/externals.ts';

export const REQUIRED_EXTERNALS = [...mainExternals, ...circlesNetworkExternals];

/** The names in `names` whose node_modules/<name>/package.json is not in the archive. */
export function missingExternals(asarPath, names = REQUIRED_EXTERNALS) {
  return names.filter((name) => {
    try {
      statFile(asarPath, path.join('node_modules', ...name.split('/'), 'package.json'));
      return false;
    } catch {
      return true;
    }
  });
}

/** Every app.asar under `outDir`, skipping the makers' output in out/make. */
export function findPackagedAsars(outDir) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 5 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === 'app.asar') found.push(full);
      else if (entry.isDirectory() && entry.name !== 'app.asar.unpacked' && full !== path.join(outDir, 'make')) {
        walk(full, depth + 1);
      }
    }
  };
  walk(outDir, 0);
  return found;
}

function main(args) {
  const asars = args.length > 0 ? args : findPackagedAsars('out');
  if (asars.length === 0) {
    console.error('No packaged app.asar under out/');
    return 1;
  }
  let failed = false;
  for (const asar of asars) {
    const missing = missingExternals(asar);
    if (missing.length > 0) {
      failed = true;
      console.error(`${asar} is missing externals from build/externals.ts: ${missing.join(', ')}`);
    } else {
      console.log(`${asar} holds all ${REQUIRED_EXTERNALS.length} externals from build/externals.ts`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
