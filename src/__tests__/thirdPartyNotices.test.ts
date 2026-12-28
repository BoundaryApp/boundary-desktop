import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = 'scripts/generate-third-party-notices.mjs';

describe('generate-third-party-notices --check', () => {
  let root: string;
  const notices = () => join(root, 'resources/licenses/THIRD_PARTY_NOTICES.md');
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const install = (name: string, version: string, licence = 'Licence text') => {
    write(`node_modules/${name}/package.json`, JSON.stringify({ name, version, license: 'MIT' }));
    write(`node_modules/${name}/LICENSE`, licence);
  };
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [join(root, script), ...args], { encoding: 'utf8' });
    return { code: result.status, output: result.stdout + result.stderr };
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'third-party-notices-'));
    // The generator imports the package tree module.
    for (const file of [script, 'build/packageTree.ts']) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      copyFileSync(file, join(root, file));
    }
    write('package.json', JSON.stringify({ dependencies: { alpha: '1.0.0' } }));
    install('alpha', '1.0.0');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('passes on the file the generator wrote', () => {
    expect(run().code).toBe(0);
    expect(run('--check').code).toBe(0);
  });

  it('names the packages that changed and leaves the file alone', () => {
    run();
    const before = readFileSync(notices(), 'utf8');
    install('alpha', '2.0.0');
    const { code, output } = run('--check');
    expect(code).toBe(1);
    expect(output).toContain('missing: alpha@2.0.0 (MIT)');
    expect(output).toContain('no longer included: alpha@1.0.0 (MIT)');
    expect(readFileSync(notices(), 'utf8')).toBe(before);
  });

  it('fails when only a licence text changed', () => {
    run();
    install('alpha', '1.0.0', 'New licence text');
    expect(run('--check')).toMatchObject({ code: 1, output: expect.stringContaining('other text differs') });
  });

  it('fails without writing when the file is missing', () => {
    expect(run('--check').code).toBe(1);
    expect(existsSync(notices())).toBe(false);
  });
});
