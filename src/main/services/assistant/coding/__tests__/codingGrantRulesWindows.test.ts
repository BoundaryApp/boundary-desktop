import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHermesProjectsOverlayYaml } from '../../hermes/hermesProjectsOverlay';
import { stackPathForHost } from '../../stackPaths';
import {
  envShadowTargets,
  refuseCodingGrantReason,
  stackCheckoutDataDirs,
  type CodingGrantRuleOptions,
} from '../codingGrantRules';

// These tests hold no POSIX host paths, so Test Build runs this file on Windows too.

const HOME = 'C:\\Users\\ana';

function options(overrides: Partial<CodingGrantRuleOptions> = {}): CodingGrantRuleOptions {
  return {
    home: HOME,
    boundaryDataPaths: [`${HOME}\\AppData\\Roaming\\Boundary`, `${HOME}\\stack-home`],
    platform: 'win32',
    isDirectory: () => true,
    realpath: (candidate) => candidate,
    ...overrides,
  };
}

describe('refuseCodingGrantReason on Windows', () => {
  it.each([
    ['a repo inside home', 'C:\\Users\\ana\\Code\\site', null],
    ['a folder on another drive', 'D:\\work\\site', null],
    ['forward slashes', 'D:/work/site', null],
    ['a folder whose name starts like a system one', 'C:\\Windows-apps', null],
    ['a path without a drive', 'Code\\site', 'not-absolute'],
    ['a second colon', 'C:\\Code\\a:b', 'unsupported-characters'],
    ['a device path, whose drive is not mapped', '\\\\?\\C:\\Code', 'unsupported-characters'],
    ['a line break', 'C:\\Code\\a\nb', 'unsupported-characters'],
    ['the system drive', 'C:\\', 'root'],
    ['another drive', 'D:\\', 'root'],
    ['home', 'C:\\Users\\ana', 'home'],
    ['home in another case', 'c:\\users\\ANA\\', 'home'],
    ['the folder above home', 'C:\\Users', 'home-ancestor'],
    ['AppData', 'C:\\Users\\ana\\AppData\\Local\\Temp', 'system'],
    ['AppData in another case', 'c:\\users\\ana\\appdata', 'system'],
    ['Windows', 'C:\\Windows\\System32', 'system'],
    ['Windows in another case', 'c:\\WINDOWS', 'system'],
    ['Program Files', 'C:\\Program Files\\App', 'system'],
    ['Program Files (x86)', 'C:\\Program Files (x86)\\App', 'system'],
    ['ProgramData', 'C:\\ProgramData\\App', 'system'],
    ['the stack home', 'C:\\Users\\ana\\Stack-Home\\project', 'boundary-data'],
  ] as const)('%s', (_label, candidate, expected) => {
    expect(refuseCodingGrantReason(candidate, options())).toBe(expected);
  });

  it('refuses a folder that contains Boundary data, in any case', () => {
    expect(
      refuseCodingGrantReason('D:\\work', options({ boundaryDataPaths: ['D:\\Work\\boundary'] }))
    ).toBe('contains-boundary-data');
  });

  it('judges a junction or short name by where it lands', () => {
    expect(
      refuseCodingGrantReason('C:\\PROGRA~1\\App', options({ realpath: () => 'C:\\Program Files\\App' }))
    ).toBe('system');
  });
});

describe('what stays hidden in a folder granted on Windows', () => {
  const temps: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  const dirent = (name: string, kind: 'file' | 'dir'): fs.Dirent =>
    ({ name, isFile: () => kind === 'file', isDirectory: () => kind === 'dir' }) as fs.Dirent;

  it('shadows every .env file', () => {
    const entries = ['.env', '.env.local', '.env.example', 'index.ts'].map((name) => dirent(name, 'file'));
    expect(envShadowTargets('C:\\Code\\site', () => entries, 'win32')).toEqual([
      'C:\\Code\\site\\.env',
      'C:\\Code\\site\\.env.local',
    ]);
  });

  it('masks the data folder of a stack checkout', () => {
    const tree: Record<string, fs.Dirent[]> = {
      'C:\\Code': [dirent('stack', 'dir')],
      'C:\\Code\\stack': [dirent('docker-compose.yml', 'file'), dirent('data', 'dir')],
      'C:\\Code\\stack\\data\\hermes': [],
    };
    const files = ['C:\\Code\\stack\\docker-compose.yml'];
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: string) => {
      if (!tree[dir]) throw new Error('ENOENT');
      return tree[dir];
    }) as unknown as typeof fs.readdirSync);
    vi.spyOn(fs, 'statSync').mockImplementation(((item: string) => ({
      isFile: () => files.includes(item),
      isDirectory: () => item in tree,
    })) as unknown as typeof fs.statSync);
    expect(stackCheckoutDataDirs('C:\\Code', 'win32')).toEqual(['C:\\Code\\stack\\data']);
  });

  // No platform is passed, so on a Windows runner this is the whole path from disk to overlay.
  it('puts the shadow and the mask over the folder the coding agent is given', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-overlay-'));
    temps.push(root);
    fs.writeFileSync(path.join(root, '.env'), 'X=1');
    fs.mkdirSync(path.join(root, 'stack', 'data', 'hermes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'stack', 'docker-compose.yml'), 'services: {}\n');
    const overlay = load(
      buildHermesProjectsOverlayYaml(
        [],
        [],
        { roots: [root], shadows: envShadowTargets(root), shadowSource: 'empty-env' },
        { dataDirs: stackCheckoutDataDirs(root), source: 'empty-dir' }
      )
    ) as { services: Record<string, { volumes: string[] }> };
    const inside = stackPathForHost(root);
    for (const service of ['opencode', 'hermes-worker']) {
      expect(overlay.services[service].volumes).toEqual([
        `${root}:${inside}`,
        `empty-env:${inside}/.env:ro`,
        `empty-dir:${inside}/stack/data:ro`,
      ]);
    }
  });
});
