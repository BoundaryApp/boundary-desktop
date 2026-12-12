import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localStackFiles } from '../../../stackHost/localStackHost';
import {
  hermesDataPath,
  hermesProfileConfigRel,
  hermesProfileEnvRel,
  profileDirRel,
  profileRel,
  removeEnvValuesFromProfiles,
  writeEnvValuesToProfiles,
} from '../hermesProfilePaths';

const hermesProfileEnvPath = (dataRoot: string, profile: string) => hermesDataPath(dataRoot, hermesProfileEnvRel(profile));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('profile paths', () => {
  it('puts the default profile in the Hermes home and named ones under profiles/', () => {
    expect(profileDirRel('')).toBe('hermes');
    expect(profileDirRel('coder')).toBe('hermes/profiles/coder');
    expect(profileRel('coder', 'SOUL.md')).toBe('hermes/profiles/coder/SOUL.md');
    expect(hermesProfileEnvRel('')).toBe('hermes/.env');
    expect(hermesProfileConfigRel('api-server')).toBe('hermes/profiles/api-server/config.yaml');
    expect(hermesDataPath('/root', 'hermes/profiles/a/.env')).toBe(path.join('/root', 'hermes', 'profiles', 'a', '.env'));
  });
});

describe('writeEnvValuesToProfiles', () => {
  it('writes into existing profiles only, and reports no change the second time', async () => {
    const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-env-'));
    dirs.push(stackRoot);
    const dataRoot = path.join(stackRoot, 'data');
    const files = localStackFiles({ stackRoot, userContentRoot: () => dataRoot });
    fs.mkdirSync(path.join(dataRoot, 'hermes', 'profiles', 'hob'), { recursive: true });
    fs.writeFileSync(hermesProfileEnvPath(dataRoot, 'hob'), 'BOUNDARY_BRIDGE_TOKEN=m\nTODOS_KEY=old\n');

    const first = await writeEnvValuesToProfiles(files, ['hob', 'gone'], { TODOS_KEY: 'rw' });
    expect(first).toEqual({ changed: true });
    expect(fs.readFileSync(hermesProfileEnvPath(dataRoot, 'hob'), 'utf8')).toBe('BOUNDARY_BRIDGE_TOKEN=m\nTODOS_KEY=rw\n');
    expect(fs.existsSync(path.join(dataRoot, 'hermes', 'profiles', 'gone'))).toBe(false);

    expect(await writeEnvValuesToProfiles(files, ['hob'], { TODOS_KEY: 'rw' })).toEqual({ changed: false });
    expect(await writeEnvValuesToProfiles(files, ['hob'], {})).toEqual({ changed: false });
  });
});

describe('removeEnvValuesFromProfiles', () => {
  it('drops only the named keys, and reports no change when none are set', async () => {
    const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-env-drop-'));
    dirs.push(stackRoot);
    const dataRoot = path.join(stackRoot, 'data');
    const files = localStackFiles({ stackRoot, userContentRoot: () => dataRoot });
    fs.mkdirSync(path.join(dataRoot, 'hermes', 'profiles', 'hob'), { recursive: true });
    fs.writeFileSync(hermesProfileEnvPath(dataRoot, 'hob'), 'BOUNDARY_BRIDGE_TOKEN=m\nTODOS_KEY=rw\n');
    expect(await removeEnvValuesFromProfiles(files, ['hob', 'gone'], ['TODOS_KEY'])).toEqual({ changed: true });
    expect(fs.readFileSync(hermesProfileEnvPath(dataRoot, 'hob'), 'utf8')).toBe('BOUNDARY_BRIDGE_TOKEN=m\n');
    expect(await removeEnvValuesFromProfiles(files, ['hob'], ['TODOS_KEY'])).toEqual({ changed: false });
  });
});
