import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localStackFiles } from '../../../stackHost/localStackHost';
import {
  hermesDataPath,
  hermesProfileConfigRel,
  hermesProfileEnvRel,
  listHermesProfiles,
  profileDirRel,
  readHermesProfileFolder,
  profileRel,
  readHermesProfileEnv,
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

describe('profiles by Hermes\'s rule', () => {
  function stack() {
    const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-profiles-'));
    dirs.push(stackRoot);
    const dataRoot = path.join(stackRoot, 'data');
    const profiles = path.join(dataRoot, 'hermes', 'profiles');
    const make = (name: string, file?: string) => {
      fs.mkdirSync(path.join(profiles, name), { recursive: true });
      if (file) fs.writeFileSync(path.join(profiles, name, file), 'x');
    };
    return { files: localStackFiles({ stackRoot, userContentRoot: () => dataRoot }), profiles, make };
  }

  it('counts a folder with an identity file and leaves out bare, deleted and badly named ones', async () => {
    const { files, profiles, make } = stack();
    make('coder', 'config.yaml');
    make('scout', 'SOUL.md');
    make('writer', 'state.db');
    // A memories/ bind-mount target or a failed create: a folder with no identity file.
    make('bare');
    fs.mkdirSync(path.join(profiles, 'bare', 'memories'));
    // An identity name that is a folder doesn't count.
    make('odd');
    fs.mkdirSync(path.join(profiles, 'odd', 'config.yaml'));
    make('gone', '.env');
    fs.mkdirSync(path.join(profiles, '.deleted'));
    fs.writeFileSync(path.join(profiles, '.deleted', 'gone'), 'deleted\n');
    make('Upper', 'config.yaml');
    make('default', 'config.yaml');
    fs.writeFileSync(path.join(profiles, 'stray.txt'), 'x');

    expect((await listHermesProfiles(files)).sort()).toEqual(['coder', 'scout', 'writer']);
    expect(await readHermesProfileFolder(files, 'coder')).toBe('profile');
    expect(await readHermesProfileFolder(files, 'bare')).toBe('not-a-profile');
    expect(await readHermesProfileFolder(files, 'odd')).toBe('not-a-profile');
    expect(await readHermesProfileFolder(files, 'gone')).toBe('deleted');
    expect(await readHermesProfileFolder(files, 'Upper')).toBe('not-a-profile');
    expect(await readHermesProfileFolder(files, 'stray.txt')).toBe('not-a-profile');
    expect(await readHermesProfileFolder(files, 'nobody')).toBe('missing');
  });

  it('counts a dangling link to an identity file, as Hermes does', async () => {
    const { files, profiles, make } = stack();
    make('moved');
    fs.symlinkSync(path.join(profiles, 'nowhere', 'config.yaml'), path.join(profiles, 'moved', 'config.yaml'));
    expect(await readHermesProfileFolder(files, 'moved')).toBe('profile');
  });

  it('lists nothing when there is no profiles folder', async () => {
    expect(await listHermesProfiles(stack().files)).toEqual([]);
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

  it('quotes a value as Hermes does, so Hermes reads it back unchanged', async () => {
    const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-env-quote-'));
    dirs.push(stackRoot);
    const dataRoot = path.join(stackRoot, 'data');
    const files = localStackFiles({ stackRoot, userContentRoot: () => dataRoot });
    fs.mkdirSync(path.join(dataRoot, 'hermes', 'profiles', 'hob'), { recursive: true });
    fs.writeFileSync(hermesProfileEnvPath(dataRoot, 'hob'), '\uFEFF# keys\nTODOS_KEY="old\nvalue"\n');
    const value = 'pa ss "q" \\ #1';
    expect(await writeEnvValuesToProfiles(files, ['hob'], { TODOS_KEY: value })).toEqual({ changed: true });
    expect(fs.readFileSync(hermesProfileEnvPath(dataRoot, 'hob'), 'utf8')).toBe('\uFEFF# keys\nTODOS_KEY="pa ss \\"q\\" \\\\ #1"\n');
    expect(await readHermesProfileEnv(files, 'hob')).toEqual({ TODOS_KEY: value });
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
