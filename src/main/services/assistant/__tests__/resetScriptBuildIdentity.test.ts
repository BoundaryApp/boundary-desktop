import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/reset-boundary-dev-state.sh picks the folders, preferences file and Podman machine
// it deletes from the build's names. These cases run its build_identity block on its own;
// the script itself is never run here, because it deletes folders.

const ROOT = path.resolve(__dirname, '../../../../..');
const SCRIPT = path.join(ROOT, 'scripts/reset-boundary-dev-state.sh');

function extractBlock(): string {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  const m = /^# BEGIN build_identity\n([\s\S]*?)^# END build_identity$/m.exec(text);
  if (!m) throw new Error('build_identity markers missing from reset-boundary-dev-state.sh');
  return m[1];
}

const TEST_BUILD = ['APP_NAME="Boundary Test"', 'APP_ID="com.boundary.desktop.test"', 'INSTANCE="boundary-test"'];

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-build-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function buildFile(lines: string[]): string {
  const file = path.join(dir, 'build.sh');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function run(env: Record<string, string> = {}, file = '') {
  const r = spawnSync(
    'bash',
    [
      '-c',
      `set -euo pipefail\n${extractBlock()}\nbuild_identity "$1" || exit 1\nprintf '%s\\n' "$APP_NAME" "$APP_ID" "$INSTANCE"`,
      'bash',
      file,
    ],
    { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } },
  );
  const [name, id, instance] = r.stdout.split('\n');
  return { status: r.status, name, id, instance, stderr: r.stderr };
}

describe('reset script build_identity', () => {
  it('defaults to the default build', () => {
    expect(run()).toMatchObject({ status: 0, name: 'Boundary', id: 'com.boundary.desktop', instance: 'boundary' });
  });

  it('uses the names in a build file', () => {
    expect(run({}, buildFile(TEST_BUILD))).toMatchObject({
      status: 0,
      name: 'Boundary Test',
      id: 'com.boundary.desktop.test',
      instance: 'boundary-test',
    });
  });

  it.each(['APP_NAME', 'APP_ID', 'INSTANCE'])('refuses a build file that leaves out %s', (key) => {
    const r = run({}, buildFile(TEST_BUILD.filter((line) => !line.startsWith(`${key}=`))));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Refusing to reset');
  });

  it('lets each build variable win over a build file on its own', () => {
    expect(run({ BOUNDARY_INSTANCE: 'boundary-other' }, buildFile(TEST_BUILD))).toMatchObject({
      status: 0,
      name: 'Boundary Test',
      id: 'com.boundary.desktop.test',
      instance: 'boundary-other',
    });
    expect(run({ BOUNDARY_APP_NAME: 'Boundary Test', BOUNDARY_APP_ID: 'com.boundary.desktop.test' })).toMatchObject({
      status: 0,
      name: 'Boundary Test',
      id: 'com.boundary.desktop.test',
      instance: 'boundary',
    });
  });

  it('treats an empty variable as unset', () => {
    expect(run({ BOUNDARY_APP_NAME: '', BOUNDARY_INSTANCE: '' })).toMatchObject({
      status: 0,
      name: 'Boundary',
      instance: 'boundary',
    });
  });

  it.each([
    ['an app name with a slash', { BOUNDARY_APP_NAME: '../Boundary' }],
    ['an app name of ..', { BOUNDARY_APP_NAME: '..' }],
    ['a whitespace app name', { BOUNDARY_APP_NAME: '   ' }],
    ['an app id with a slash', { BOUNDARY_APP_ID: 'com/boundary' }],
    ['an instance with a space', { BOUNDARY_INSTANCE: 'boundary test' }],
    ['an instance starting with a dash', { BOUNDARY_INSTANCE: '-boundary' }],
  ])('refuses %s', (_name, env) => {
    const r = run(env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Refusing to reset');
  });
});
