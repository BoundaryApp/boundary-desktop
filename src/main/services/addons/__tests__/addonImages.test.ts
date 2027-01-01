import { describe, expect, it } from 'vitest';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import {
  compareAddonVersions,
  composeDefault,
  defaultImageRef,
  installedAddonVersion,
  installedImageRef,
  parseImageRef,
  versionOfTag,
} from '../addonImages';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const N8N_COMPOSE = 'x-n8n: &n8n\n  image: ${N8N_IMAGE:-n8nio/n8n:2.50.8}\n';

describe('parseImageRef', () => {
  it('drops Docker Hub’s own prefixes', () => {
    expect(parseImageRef('docker.io/n8nio/n8n:2.50.8')).toEqual({ repository: 'n8nio/n8n', tag: '2.50.8', digest: null });
    expect(parseImageRef('docker.io/library/nginx:1.30.8')?.repository).toBe('nginx');
  });

  it('reads a tag with a digest, and either alone', () => {
    expect(parseImageRef(`actualbudget/actual-server:26.12.0@${DIGEST}`)).toEqual({
      repository: 'actualbudget/actual-server',
      tag: '26.12.0',
      digest: DIGEST,
    });
    expect(parseImageRef(`n8nio/n8n@${DIGEST}`)).toEqual({ repository: 'n8nio/n8n', tag: null, digest: DIGEST });
    expect(parseImageRef('n8nio/n8n')).toEqual({ repository: 'n8nio/n8n', tag: null, digest: null });
  });

  it('keeps a registry’s port in the repository', () => {
    expect(parseImageRef('localhost:5000/x/y:1.0.0')).toEqual({ repository: 'localhost:5000/x/y', tag: '1.0.0', digest: null });
    expect(parseImageRef('localhost:5000/x/y')).toEqual({ repository: 'localhost:5000/x/y', tag: null, digest: null });
  });

  it.each(['', 'n8nio/n8n:', 'n8nio/n8n:2.50.8@sha256:short', 'n8nio/n8n:2.50.8 extra', '${N8N_IMAGE}', ':2.50.8'])(
    'refuses %j',
    (ref) => {
      expect(parseImageRef(ref)).toBeNull();
    }
  );
});

describe('versionOfTag', () => {
  it('reads dotted numbers, with or without a v', () => {
    expect(versionOfTag('v1.5.8')).toBe('1.5.8');
    expect(versionOfTag('26.12.0')).toBe('26.12.0');
  });

  it.each(['latest', '1.5.9rc1', '1.5.8-alpine', 'v', '1.', ''])('gives null for %j', (tag) => {
    expect(versionOfTag(tag)).toBeNull();
  });
});

describe('composeDefault', () => {
  it('reads the default after :-', () => {
    expect(composeDefault('  image: ${N8N_IMAGE:-n8nio/n8n:2.50.8}\n', 'N8N_IMAGE')).toBe('n8nio/n8n:2.50.8');
  });

  it('matches the whole key and skips comments', () => {
    const text = '# image: ${N8N_IMAGE:-n8nio/n8n:1.0.0}\nimage: ${MY_N8N_IMAGE:-x:1.0.0}\nimage: ${N8N_IMAGE:-n8nio/n8n:2.50.8}\n';
    expect(composeDefault(text, 'N8N_IMAGE')).toBe('n8nio/n8n:2.50.8');
  });

  it('gives null for a key with no default', () => {
    expect(composeDefault('image: ${N8N_IMAGE}\n', 'N8N_IMAGE')).toBeNull();
    expect(composeDefault('image: ${N8N_IMAGE:-}\n', 'N8N_IMAGE')).toBeNull();
  });
});

describe('the installed version', () => {
  const n8n = (env: string | null) =>
    createFakeStackFiles({ 'stack:addons/n8n/compose.yml': N8N_COMPOSE, ...(env === null ? {} : { 'stack:.env': env }) });

  it('takes .env over the stack’s default', async () => {
    const files = n8n('N8N_IMAGE=n8nio/n8n:2.50.16\n');
    expect(await installedImageRef(files, 'n8n')).toBe('n8nio/n8n:2.50.16');
    expect(await defaultImageRef(files, 'n8n')).toBe('n8nio/n8n:2.50.8');
    expect(await installedAddonVersion(files, 'n8n')).toBe('2.50.16');
  });

  it.each([['an empty key', 'N8N_IMAGE=\n'], ['a commented-out key', '# N8N_IMAGE=n8nio/n8n:1.0.0\n'], ['no .env', null]])(
    'uses the default with %s',
    async (_name, env) => {
      expect(await installedAddonVersion(n8n(env), 'n8n')).toBe('2.50.8');
    }
  );

  it('gives null when the compose file is missing', async () => {
    const files = createFakeStackFiles({ 'stack:.env': '' });
    expect(await defaultImageRef(files, 'twenty')).toBeNull();
    expect(await installedImageRef(files, 'twenty')).toBeNull();
    expect(await installedAddonVersion(files, 'twenty')).toBeNull();
  });

  it('gives null for a tag that isn’t a version', async () => {
    expect(await installedAddonVersion(n8n('N8N_IMAGE=n8nio/n8n:latest\n'), 'n8n')).toBeNull();
    expect(await installedAddonVersion(n8n(`N8N_IMAGE=n8nio/n8n@${DIGEST}\n`), 'n8n')).toBeNull();
  });

  it('gives null, not the default, when .env can’t be read', async () => {
    const files = n8n('N8N_IMAGE=n8nio/n8n:2.50.16\n');
    const readText = files.readText.bind(files);
    files.readText = async (location, relPath) => {
      if (relPath === '.env') throw new Error('connection lost');
      return readText(location, relPath);
    };
    expect(await installedAddonVersion(files, 'n8n')).toBeNull();
  });

  it('reads an add-on built from the tree from its manifest', async () => {
    const files = createFakeStackFiles({ 'stack:addons/bitwarden/addon.json': JSON.stringify({ version: '1.2.0' }) });
    expect(await installedAddonVersion(files, 'bitwarden')).toBe('1.2.0');
  });

  it.each([['is missing', null], ['isn’t JSON', '{'], ['has no version', '{}'], ['has a version that isn’t text', '{"version":1}']])(
    'gives null when the manifest %s',
    async (_name, manifest) => {
      const files = createFakeStackFiles(manifest === null ? {} : { 'stack:addons/email/addon.json': manifest });
      expect(await installedAddonVersion(files, 'email')).toBeNull();
    }
  );
});

describe('compareAddonVersions', () => {
  it.each([
    ['2.50.16', '2.50.8', 1],
    ['2.50.8', '2.50.16', -1],
    ['2.9', '2.9.0', 0],
    ['2.9.1', '2.9', 1],
    ['26.12.0', '26.12.0', 0],
    ['10.0', '9.9.9', 1],
  ])('compares %s with %s by number', (a, b, sign) => {
    expect(Math.sign(compareAddonVersions(a, b)!)).toBe(sign);
  });

  it.each([
    ['latest', '2.50.8'],
    ['2.50.8', '1.5.9rc1'],
    ['', ''],
    ['v2.0.0', '2.0.0'],
  ])('can’t compare %j with %j', (a, b) => {
    expect(compareAddonVersions(a, b)).toBeNull();
  });
});
