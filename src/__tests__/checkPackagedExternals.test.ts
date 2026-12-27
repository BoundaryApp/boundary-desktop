import { createPackage } from '@electron/asar';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { circlesNetworkExternals, mainExternals } from '../../build/externals';
import {
  REQUIRED_EXTERNALS,
  findPackagedAsars,
  missingExternals,
} from '../../scripts/check-packaged-externals.mjs';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'packaged-externals-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeFile(file: string, content = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function packAsar(files: string[]): Promise<string> {
  const src = path.join(tmp, 'app');
  writeFile(path.join(src, 'package.json'));
  for (const file of files) writeFile(path.join(src, file));
  const asar = path.join(tmp, 'app.asar');
  await createPackage(src, asar);
  return asar;
}

describe('missingExternals', () => {
  it('names a package whose package.json is not in the archive and passes one that is', async () => {
    const asar = await packAsar(['node_modules/present/package.json', 'node_modules/@scope/pkg/package.json']);
    expect(missingExternals(asar, ['present', '@scope/pkg', 'absent', '@scope/absent'])).toEqual([
      'absent',
      '@scope/absent',
    ]);
  });

  it('does not count a folder without package.json as present', async () => {
    const asar = await packAsar(['node_modules/hollow/index.js']);
    expect(missingExternals(asar, ['hollow'])).toEqual(['hollow']);
  });

  it('checks every name in build/externals.ts by default', () => {
    expect(REQUIRED_EXTERNALS).toEqual([...mainExternals, ...circlesNetworkExternals]);
  });
});

describe('findPackagedAsars', () => {
  it('finds the packaged app on each platform layout and skips the makers output', () => {
    const out = path.join(tmp, 'out');
    const mac = path.join(out, 'Boundary-darwin-arm64/Boundary.app/Contents/Resources/app.asar');
    const win = path.join(out, 'Boundary-win32-x64/resources/app.asar');
    writeFile(mac);
    writeFile(win);
    writeFile(path.join(out, 'make/squirrel.windows/x64/resources/app.asar'));
    expect(findPackagedAsars(out).sort()).toEqual([mac, win].sort());
  });

  it('returns nothing when out/ does not exist', () => {
    expect(findPackagedAsars(path.join(tmp, 'out'))).toEqual([]);
  });
});

describe('Test Build', () => {
  it('runs the check after packaging', () => {
    const workflow = fs.readFileSync('.github/workflows/test-build.yml', 'utf8');
    expect(workflow).toContain('run: bun scripts/check-packaged-externals.mjs');
  });
});
