import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdatableAddonId } from '../../../../shared/types/addonUpdates';
import { ADDON_IMAGES } from '../../addons/addonImages';
import { readAddonVersions, updateAddonVersions, type AddonVersionRecords } from '../../addons/addonVersionStore';
import { localStackFiles } from '../../stackHost/localStackHost';
import { projectEnvViaFiles } from '../projectEnv';
import { forgetAddonVersion, pinsToKeep, readImagePins, settlePendingAddonUpdate, syncStackImagePins } from '../stackImagePins';

const h = vi.hoisted(() => ({ versions: {} as Record<string, unknown> }));
vi.mock('../AssistantStackStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../AssistantStackStore')>()),
  getStoredAddonVersions: (root: string) => h.versions[root],
  setStoredAddonVersions: (root: string, records: unknown): void => void (h.versions[root] = records),
}));

// Shaped like the stack's .env at v0.3.1 and .env.example at v0.3.3.
const OLD_ENV = [
  'NEO4J_PASSWORD=secret',
  'N8N_IMAGE=n8nio/n8n:1.107.4',
  'CALDAV_MCP_IMAGE=ghcr.io/gelse/caldav-mcp:v0.1.0',
  'LIGHTRAG_IMAGE=ghcr.io/hkuds/lightrag:v1.4.9.3',
  'SEARXNG_IMAGE=docker.io/searxng/searxng:2026.8.11-e8e710e42',
  'HERMES_AGENT_IMAGE_TAG=v2026.9.14',
  'HERMES_WEBUI_IMAGE_TAG=0.52.113',
  'HERMES_TERMINAL_BACKEND=ssh',
  '',
].join('\n');

const NEW_EXAMPLE = [
  '### Image pins',
  'N8N_IMAGE=n8nio/n8n:2.43.7',
  'LIGHTRAG_IMAGE=ghcr.io/hkuds/lightrag:v1.5.7',
  'SEARXNG_IMAGE=docker.io/searxng/searxng:2026.8.11-e8e710e42',
  'VIKUNJA_PROXY_IMAGE=nginx:1.30.6-alpine',
  'HERMES_AGENT_IMAGE_TAG=v0.22.2',
  'HERMES_WEBUI_IMAGE_TAG=0.52.458',
  '# IMAGE_PREFIX=assistant',
  '# OPENCODE_IMAGE=commented-out',
  'NEO4J_PASSWORD=change-me',
  '',
].join('\n');

describe('stackImagePins', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  /** A project holding these files: `sync` runs the sync on it, and `env` reads its `.env`. */
  function project(envContents: string, exampleContents: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-pins-'));
    dir = root;
    fs.writeFileSync(path.join(root, '.env'), envContents);
    fs.writeFileSync(path.join(root, '.env.example'), exampleContents);
    const files = localStackFiles({ stackRoot: root, userContentRoot: () => root });
    return {
      sync: () => syncStackImagePins(files, projectEnvViaFiles(files)),
      env: () => fs.readFileSync(path.join(root, '.env'), 'utf8'),
    };
  }

  it('reads only set image keys', () => {
    expect([...readImagePins(NEW_EXAMPLE).keys()]).toEqual([
      'N8N_IMAGE',
      'LIGHTRAG_IMAGE',
      'SEARXNG_IMAGE',
      'VIKUNJA_PROXY_IMAGE',
      'HERMES_AGENT_IMAGE_TAG',
      'HERMES_WEBUI_IMAGE_TAG',
    ]);
  });

  it('moves every image pin to the example and drops retired ones, and reports whether it changed', async () => {
    const { sync, env } = project(OLD_ENV, NEW_EXAMPLE);
    expect(await sync()).toBe(true);
    const next = env();
    const pins = readImagePins(next);
    expect(pins.get('N8N_IMAGE')).toBe('n8nio/n8n:2.43.7');
    expect(pins.get('LIGHTRAG_IMAGE')).toBe('ghcr.io/hkuds/lightrag:v1.5.7');
    expect(pins.get('HERMES_AGENT_IMAGE_TAG')).toBe('v0.22.2');
    expect(pins.get('HERMES_WEBUI_IMAGE_TAG')).toBe('0.52.458');
    expect(pins.get('VIKUNJA_PROXY_IMAGE')).toBe('nginx:1.30.6-alpine');
    expect(pins.has('CALDAV_MCP_IMAGE')).toBe(false);
    expect(pins.has('OPENCODE_IMAGE')).toBe(false);
    // Secrets and other settings are left alone.
    expect(next).toContain('NEO4J_PASSWORD=secret\n');
    expect(next).toContain('HERMES_TERMINAL_BACKEND=ssh\n');
    expect(await sync()).toBe(false);
    expect(env()).toBe(next);
  });

  it('changes nothing when the example has no image pins', async () => {
    const { sync, env } = project(OLD_ENV, 'NEO4J_PASSWORD=x\n');
    expect(await sync()).toBe(false);
    expect(env()).toBe(OLD_ENV);
  });
});

const digest = (c: string) => `@sha256:${c.repeat(64)}`;
const N8N_16 = `n8nio/n8n:2.50.16${digest('a')}`;
const N8N_12 = `n8nio/n8n:2.50.12${digest('b')}`;
const TWENTY_72 = `twentycrm/twenty:v2.72.0${digest('c')}`;
const NO_RECORDS: AddonVersionRecords = { installed: {}, failed: [], pending: null };

describe('add-on versions Boundary installed', () => {
  let root: string;

  beforeEach(() => {
    h.versions = {};
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-kept-pins-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const files = () => localStackFiles({ stackRoot: root, userContentRoot: () => root });
  const env = () => fs.readFileSync(path.join(root, '.env'), 'utf8');
  const writeEnv = (contents: string) => fs.writeFileSync(path.join(root, '.env'), contents);
  const record = (change: Partial<AddonVersionRecords>) => updateAddonVersions(root, (r) => ({ ...r, ...change }));

  /** The project's env, counting the calls that reach it. */
  function countedEnv() {
    const real = projectEnvViaFiles(files());
    return { set: vi.fn(real.set), unset: vi.fn(real.unset) };
  }

  /** The new tree's default for an add-on, set in `.env.example` or only in its compose file. */
  function tree(id: UpdatableAddonId, ref: string, { commentedOut = false } = {}): void {
    const { key, composeFile } = ADDON_IMAGES[id];
    fs.mkdirSync(path.join(root, path.dirname(composeFile)), { recursive: true });
    fs.writeFileSync(path.join(root, composeFile), `services:\n  x:\n    image: \${${key}:-${ref}}\n`);
    fs.writeFileSync(path.join(root, '.env.example'), `SEARXNG_IMAGE=searxng/searxng:1\n${commentedOut ? '# ' : ''}${key}=${ref}\n`);
  }

  async function sync(): Promise<string[]> {
    const kept = await pinsToKeep(files(), root);
    await syncStackImagePins(files(), projectEnvViaFiles(files()), kept);
    return [...kept.keys()];
  }

  describe('through a stack upgrade', () => {
    beforeEach(() => record({ installed: { n8n: { key: 'N8N_IMAGE', ref: N8N_16 } } }));

    it('stay when they are newer than the new tree’s', async () => {
      writeEnv(`N8N_IMAGE=${N8N_16}\n`);
      tree('n8n', 'n8nio/n8n:2.50.8');
      expect(await sync()).toEqual(['N8N_IMAGE']);
      expect(env()).toContain(`N8N_IMAGE=${N8N_16}\n`);
      expect(readAddonVersions(root).installed.n8n?.ref).toBe(N8N_16);
    });

    it('stay when the new tree’s version can’t be read', async () => {
      const ref = 'twentycrm/twenty:v2.72.0';
      record({ installed: { twenty: { key: 'TWENTY_IMAGE', ref } } });
      const unreadable = {
        ...files(),
        readText: async (location: 'stack', relPath: string): Promise<string | null> => {
          if (relPath === 'addons/twenty/compose.yml') throw new Error('EMFILE');
          return relPath === '.env.example' ? '# TWENTY_IMAGE=\n' : null;
        },
      } as ReturnType<typeof files>;
      expect([...(await pinsToKeep(unreadable, root))]).toEqual([['TWENTY_IMAGE', ref]]);
      expect(readAddonVersions(root).installed.twenty?.ref).toBe(ref);
    });

    it('are written back when .env lost them', async () => {
      writeEnv('N8N_IMAGE=n8nio/n8n:2.48.7\n');
      tree('n8n', 'n8nio/n8n:2.50.8');
      await sync();
      expect(env()).toContain(`N8N_IMAGE=${N8N_16}\n`);
    });

    it.each([
      ['a newer version', 'n8nio/n8n:2.51.0'],
      ['the same version', 'n8nio/n8n:2.50.16'],
      ['another repository', 'ghcr.io/n8n-io/n8n:2.50.8'],
      ['a tag that isn’t a version', 'n8nio/n8n:latest'],
    ])('give way to %s, and the record goes', async (_name, ref) => {
      writeEnv(`N8N_IMAGE=${N8N_16}\n`);
      tree('n8n', ref);
      expect(await sync()).toEqual([]);
      expect(env()).toContain(`N8N_IMAGE=${ref}\n`);
      expect(readAddonVersions(root).installed).toEqual({});
    });

    it('stay set for a key the new tree leaves to compose', async () => {
      record({ installed: { twenty: { key: 'TWENTY_IMAGE', ref: TWENTY_72 } } });
      writeEnv(`TWENTY_IMAGE=${TWENTY_72}\n`);
      tree('twenty', 'twentycrm/twenty:v2.71.0', { commentedOut: true });
      await sync();
      expect(env()).toContain(`TWENTY_IMAGE=${TWENTY_72}\n`);
    });

    it('give way to a newer version the new tree leaves to compose', async () => {
      record({ installed: { twenty: { key: 'TWENTY_IMAGE', ref: TWENTY_72 } } });
      writeEnv(`TWENTY_IMAGE=${TWENTY_72}\n`);
      tree('twenty', 'twentycrm/twenty:v2.73.0', { commentedOut: true });
      await sync();
      expect(env()).not.toContain('TWENTY_IMAGE');
    });

    it('leave failures and a pending update as they were', async () => {
      const failed = [{ id: 'n8n' as const, ref: N8N_12, version: '2.50.12', at: '2026-12-28T12:00:00.000Z' }];
      const pending = { id: 'twenty' as const, key: 'TWENTY_IMAGE', ref: TWENTY_72, previous: null as null };
      record({ failed, pending });
      writeEnv('');
      tree('n8n', 'n8nio/n8n:2.51.0');
      await sync();
      expect(readAddonVersions(root)).toEqual({ installed: {}, failed, pending });
    });
  });

  it('with no records, the sync writes what it writes without them, and stores nothing', async () => {
    fs.writeFileSync(path.join(root, '.env.example'), NEW_EXAMPLE);
    writeEnv(OLD_ENV);
    const before = countedEnv();
    await syncStackImagePins(files(), before);
    const expected = env();

    writeEnv(OLD_ENV);
    const after = countedEnv();
    await syncStackImagePins(files(), after, await pinsToKeep(files(), root));
    expect(env()).toBe(expected);
    expect(after.set.mock.calls).toEqual(before.set.mock.calls);
    expect(after.unset.mock.calls).toEqual(before.unset.mock.calls);
    expect(h.versions).toEqual({});
  });

  describe('settlePendingAddonUpdate', () => {
    const pending = (previous: string | null) => ({ id: 'n8n' as const, key: 'N8N_IMAGE', ref: N8N_16, previous });

    it('puts the earlier image back and leaves the update to be resumed', async () => {
      record({ pending: pending('n8nio/n8n:2.50.8') });
      writeEnv(`A=1\nN8N_IMAGE=${N8N_16}\n`);
      expect(await settlePendingAddonUpdate(root, files(), countedEnv())).toBe(true);
      expect(env()).toBe('A=1\nN8N_IMAGE=n8nio/n8n:2.50.8\n');
      expect(readAddonVersions(root).pending).toEqual(pending('n8nio/n8n:2.50.8'));
    });

    it('unsets a key that was unset before', async () => {
      record({ pending: pending(null) });
      writeEnv(`A=1\nN8N_IMAGE=${N8N_16}\n`);
      await settlePendingAddonUpdate(root, files(), countedEnv());
      expect(env()).toBe('A=1\n');
    });

    it('does nothing the second time, or once a stack upgrade moved the key on', async () => {
      record({ pending: pending('n8nio/n8n:2.50.8') });
      writeEnv(`N8N_IMAGE=${N8N_16}\n`);
      await settlePendingAddonUpdate(root, files(), countedEnv());
      for (const contents of [env(), 'N8N_IMAGE=n8nio/n8n:2.51.0\n']) {
        writeEnv(contents);
        const again = countedEnv();
        expect(await settlePendingAddonUpdate(root, files(), again)).toBe(false);
        expect(again.set).not.toHaveBeenCalled();
        expect(again.unset).not.toHaveBeenCalled();
        expect(env()).toBe(contents);
      }
    });

    it('doesn’t touch .env with no pending update, or with no .env', async () => {
      const untouched = countedEnv();
      writeEnv(`N8N_IMAGE=${N8N_16}\n`);
      await settlePendingAddonUpdate(root, files(), untouched);
      fs.rmSync(path.join(root, '.env'));
      record({ pending: pending('n8nio/n8n:2.50.8') });
      await settlePendingAddonUpdate(root, files(), untouched);
      expect(untouched.set).not.toHaveBeenCalled();
      expect(untouched.unset).not.toHaveBeenCalled();
    });
  });

  describe('forgetAddonVersion', () => {
    const failed = (id: UpdatableAddonId, ref: string) => ({ id, ref, version: '1.0.0', at: '2026-12-28T12:00:00.000Z' });

    it('unsets the key and drops the add-on’s records, not another’s', async () => {
      const twenty = { key: 'TWENTY_IMAGE', ref: TWENTY_72 };
      record({
        installed: { n8n: { key: 'N8N_IMAGE', ref: N8N_12 }, twenty },
        failed: [failed('n8n', N8N_16), failed('twenty', TWENTY_72)],
        pending: { id: 'n8n', key: 'N8N_IMAGE', ref: N8N_16, previous: N8N_12 },
      });
      writeEnv(`A=1\nN8N_IMAGE=${N8N_12}\nTWENTY_IMAGE=${TWENTY_72}\n`);
      await forgetAddonVersion(root, projectEnvViaFiles(files()), 'n8n');
      expect(env()).toBe(`A=1\nTWENTY_IMAGE=${TWENTY_72}\n`);
      expect(readAddonVersions(root)).toEqual({ installed: { twenty }, failed: [failed('twenty', TWENTY_72)], pending: null });
    });

    it('leaves the stack’s own version in .env, and still drops failures', async () => {
      record({ failed: [failed('n8n', N8N_16)] });
      writeEnv('N8N_IMAGE=n8nio/n8n:2.50.8\n');
      const untouched = countedEnv();
      await forgetAddonVersion(root, untouched, 'n8n');
      expect(untouched.unset).not.toHaveBeenCalled();
      expect(readAddonVersions(root)).toEqual(NO_RECORDS);
    });

    it('stores nothing for an add-on with no records', async () => {
      const untouched = countedEnv();
      await forgetAddonVersion(root, untouched, 'n8n');
      expect(untouched.unset).not.toHaveBeenCalled();
      expect(h.versions).toEqual({});
    });

    it('keeps the records when the key can’t be unset, since .env still names the version', async () => {
      const installed = { n8n: { key: 'N8N_IMAGE', ref: N8N_16 } };
      record({ installed });
      const busy = { set: vi.fn(), unset: vi.fn().mockRejectedValue(new Error('busy')) };
      await expect(forgetAddonVersion(root, busy, 'n8n')).rejects.toThrow('busy');
      expect(readAddonVersions(root).installed).toEqual(installed);
    });
  });
});
