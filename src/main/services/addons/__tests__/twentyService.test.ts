import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonId } from '../../../../shared/types/addons';
import type { AddonScriptOutcome, AddonScriptRun } from '../addonScript';
import type { TwentyConnectInput } from '../crmScript';

const pending = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock('../../assistant/AssistantStackService', () => ({
  getAssistantStackAccess: vi.fn(),
  reloadHermesForAddons: vi.fn(),
}));
vi.mock('../../assistant/AssistantStackStore', () => ({
  getInstalledAddons: (): AddonId[] => [],
  setAddonInstalled: vi.fn(),
  getPendingAddonChanges: () => pending.list,
  setPendingAddonChanges: (_root: string, list: string[]) => {
    pending.list = list;
  },
}));
vi.mock('../../assistant/resolveAssistantRoot', () => ({
  tryResolveAssistantRoot: () => ({ root: '/stacks/test' }),
}));

import { runExclusive } from '../addonLock';
import { pendingChanges } from '../pendingRestart';
import { createTwentyService, type TwentyServiceDeps } from '../twentyService';
import {
  HOSTED_SETTINGS,
  LOCAL_SETTINGS,
  readTwentyWorkspace,
  twentyWorkspacesDir,
  writeTwentyWorkspace,
} from './twentyStoreFixtures';
import { THIS_HOST } from '../../../thisHost';

type RunOptions = Parameters<TwentyServiceDeps['run']>[0];

const input = (over: Partial<TwentyConnectInput> = {}): TwentyConnectInput => ({
  slug: 'work',
  url: 'https://crm.example.com',
  keyRw: 'rw-key',
  keyRo: 'ro-key',
  access: 'read',
  replace: false,
  ...over,
});

const runScript: TwentyServiceDeps['runScript'] = async () => 0;
const WS_ID = '3f2a6c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';

describe('twenty service', () => {
  let root: string;
  let dir: string;
  let calls: RunOptions[];
  let result: { code: number; lines: string[] };

  const make = (over: Partial<TwentyServiceDeps> = {}) =>
    createTwentyService({
      root: () => root,
      baseEnv: async () => ({ PATH: '/usr/bin', TWENTY_WORKSPACE_URL: 'http://localhost:3000' }),
      runScript,
      run: async (options) => {
        calls.push(options);
        return result;
      },
      remote: () => false,
      // A hosted Twenty that doesn't answer: the workspace id lookup stores nothing.
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
      ...over,
    });

  beforeEach(() => {
    pending.list = [];
    calls = [];
    result = { code: 0, lines: ["[crm] Saved workspace 'work'"] };
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'twenty-service-'));
    dir = twentyWorkspacesDir(root);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('lists the stored workspaces without their keys, and nothing without a stack root', async () => {
    writeTwentyWorkspace(dir, 'work', HOSTED_SETTINGS, { keyRw: 'secret' });
    const [work] = await make().listWorkspaces();
    expect(work).toMatchObject({ slug: 'work', local: false, hasWriteKey: true });
    expect(JSON.stringify(work)).not.toContain('secret');
    expect(await make({ root: () => null }).listWorkspaces()).toEqual([]);
  });

  // The stdout of crm.sh add and remove. Up to stack v0.3.17 both end with the reload hint; from
  // v0.3.18 addon.sh reloads Hermes, and add prints the hint only after turning
  // TWENTY_MCP_ENABLED on.
  const OLD_ADD = ['[crm] Wrote /data/addons/twenty/instances/work.json (crm-work)', '[crm] Next: make hermes-reload'];
  const NEW_ADD = ['[crm] Connected work; Hermes entries: crm-work'];
  const NEW_ADD_FLAG_ON = [...NEW_ADD, '[crm] Set TWENTY_MCP_ENABLED=1', '[crm] Next: make hermes-reload'];
  const OLD_REMOVE = ['[crm] Removed work', '[crm] Next: make hermes-reload (drops crm-work from Hermes)'];
  const NEW_REMOVE = ['[crm] Disconnected work'];

  it('connect runs crm.sh add without TWENTY_WORKSPACE_URL and adds the pending text when crm.sh owes a reload', async () => {
    result = { code: 0, lines: OLD_ADD };
    const service = make();
    expect(await service.connect(input())).toEqual({ ok: true, checks: [] });
    expect(calls[0].args).toEqual(['add', '--slug', 'work', '--url', 'https://crm.example.com']);
    expect(calls[0].runScript).toBe(runScript);
    expect(calls[0].env.PATH).toBe('/usr/bin');
    expect('TWENTY_WORKSPACE_URL' in calls[0].env).toBe(false);
    expect(pendingChanges()).toEqual(['Connect crm-work (look things up)']);

    await service.connect(input({ slug: 'sales', access: 'write' }));
    expect(pendingChanges()).toEqual(['Connect crm-work (look things up)', 'Connect crm-sales (make changes)']);
  });

  it('connect adds no pending text when crm.sh already reloaded Hermes (stack v0.3.18)', async () => {
    result = { code: 0, lines: NEW_ADD };
    expect(await make().connect(input())).toEqual({ ok: true, checks: [] });
    expect(pendingChanges()).toEqual([]);
  });

  it('connect adds the pending text when crm.sh turned TWENTY_MCP_ENABLED on after its reload', async () => {
    result = { code: 0, lines: NEW_ADD_FLAG_ON };
    await make().connect(input());
    expect(pendingChanges()).toEqual(['Connect crm-work (look things up)']);
  });

  it('connect and disconnect leave the local workspace stored while Twenty is not installed', async () => {
    writeTwentyWorkspace(dir, 'main', LOCAL_SETTINGS);
    writeTwentyWorkspace(dir, 'work', HOSTED_SETTINGS);
    const service = make();
    await service.connect(input({ slug: 'sales' }));
    await service.disconnect('work');
    expect(fs.readdirSync(path.join(dir, 'instances')).sort()).toEqual(['main.json', 'work.json']);
    expect(calls).toHaveLength(2);
  });

  it('connect returns a failure and adds nothing', async () => {
    result = { code: 1, lines: ['[crm] ERROR: no answer from https://crm.example.com/mcp — check the URL; nothing written'] };
    expect(await make().connect(input())).toMatchObject({ ok: false, reason: 'no-answer' });
    expect(pendingChanges()).toEqual([]);
  });

  it('disconnect runs crm.sh remove and adds the pending text when crm.sh owes a reload', async () => {
    writeTwentyWorkspace(dir, 'work', HOSTED_SETTINGS);
    result = { code: 0, lines: OLD_REMOVE };
    await make().disconnect('work');
    expect(calls[0].args).toEqual(['remove', '--slug', 'work']);
    expect('TWENTY_WORKSPACE_URL' in calls[0].env).toBe(false);
    expect(pendingChanges()).toEqual(['Disconnect crm-work']);
  });

  it('disconnect adds no pending text when crm.sh already reloaded Hermes (stack v0.3.18)', async () => {
    writeTwentyWorkspace(dir, 'work', HOSTED_SETTINGS);
    result = { code: 0, lines: NEW_REMOVE };
    await make().disconnect('work');
    expect(pendingChanges()).toEqual([]);
  });

  it('disconnect sets TWENTY_MCP_ENABLED in .env for the workspaces left, which crm.sh remove leaves', async () => {
    writeTwentyWorkspace(dir, 'work', HOSTED_SETTINGS);
    fs.writeFileSync(path.join(root, '.env'), 'TWENTY_LOCAL_ENABLED=0\nTWENTY_MCP_ENABLED=1\n');
    // As crm.sh remove does: the instance file goes, the flag stays.
    const removing = make({
      run: async (options) => {
        calls.push(options);
        fs.rmSync(path.join(dir, 'instances', 'work.json'));
        return result;
      },
    });
    await removing.disconnect('work');
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('TWENTY_LOCAL_ENABLED=0\nTWENTY_MCP_ENABLED=0\n');
  });

  it('disconnect refuses the local workspace', async () => {
    writeTwentyWorkspace(dir, 'main', LOCAL_SETTINGS);
    await expect(make().disconnect('main')).rejects.toThrow(
      `crm-main is ${THIS_HOST}’s Twenty. Turn it off on its card instead.`
    );
    expect(calls).toEqual([]);
    expect(pendingChanges()).toEqual([]);
  });

  it('disconnect rejects with the script error and adds nothing', async () => {
    result = { code: 1, lines: ["[crm] ERROR: no workspace 'work'"] };
    await expect(make().disconnect('work')).rejects.toThrow("no workspace 'work'");
    expect(pendingChanges()).toEqual([]);
  });

  it('setAccess refuses while the workspace lacks the needed key', async () => {
    const settings = { ...HOSTED_SETTINGS, access: 'write' };
    writeTwentyWorkspace(dir, 'work', settings, { keyRw: 'k' });
    await expect(make().setAccess('work', 'read')).rejects.toThrow(
      'crm-work has no read-only key. Connect it again with one.'
    );
    expect(readTwentyWorkspace(dir, 'work')).toEqual(settings);
    expect(pendingChanges()).toEqual([]);
  });

  it('setAccess rewrites the stored access and keeps one pending line per workspace', async () => {
    writeTwentyWorkspace(dir, 'work', { ...HOSTED_SETTINGS, access: 'write' }, { keyRw: 'k', keyRo: 'r' });
    const service = make();
    await service.setAccess('work', 'read');
    expect(readTwentyWorkspace(dir, 'work')).toMatchObject({ access: 'read' });
    expect(pendingChanges()).toEqual(['crm-work: look things up']);
    await service.setAccess('work', 'write');
    expect(pendingChanges()).toEqual(['crm-work: make changes']);
  });

  describe('connecting a workspace again', () => {
    const STORED = {
      ...HOSTED_SETTINGS,
      access: 'write',
      workspace_url: 'https://crm.example.com/acme/',
      workspace_id: 'ws-9',
      trust: 'untrusted',
      share: 'rw',
      bind: { default: 'rw', browser: 'rw', 'api-server': 'ro' },
    };
    let addonCalls: AddonScriptRun[];
    const done: AddonScriptOutcome = { kind: 'done', done: { phase: 'done' }, lines: [] };
    const runAddon = async (options: AddonScriptRun): Promise<AddonScriptOutcome> => {
      addonCalls.push(options);
      return done;
    };
    // The line in stack v0.3.18's crm.sh add that hands the workspace to addon.sh connect.
    const hookStack = () => {
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'scripts', 'crm.sh'), 'printf \'%s}\' "$body" | addon_human crm twenty connect "$slug"\n');
    };

    beforeEach(() => {
      addonCalls = [];
      writeTwentyWorkspace(dir, 'work', STORED, { keyRw: 'old-rw', keyRo: 'old-ro' });
      fs.writeFileSync(path.join(root, '.env'), 'TWENTY_MCP_ENABLED=1\n');
    });

    it('keeps the stored id, browser address, trust, share and bind (stack v0.3.18)', async () => {
      hookStack();
      const result = await make({ runAddon }).connect(input({ replace: true, keyRw: '', keyRo: 'new-ro' }));
      expect(result).toEqual({ ok: true, checks: [] });
      expect(calls).toEqual([]);
      expect(addonCalls[0].args).toEqual(['connect', 'twenty', '--instance', 'work', '--force', '--json']);
      expect(addonCalls[0].input).toEqual({
        url: 'https://crm.example.com',
        access: 'read',
        local: false,
        workspace_url: 'https://crm.example.com/acme/',
        workspace_id: 'ws-9',
        trust: 'untrusted',
        share: 'rw',
        bind: { default: 'rw', browser: 'rw', 'api-server': 'ro' },
        key_ro: 'new-ro',
      });
      expect('TWENTY_WORKSPACE_URL' in addonCalls[0].env).toBe(false);
      expect(pendingChanges()).toEqual([]);
    });

    it('keeps nothing when the address changes, since that is another workspace', async () => {
      hookStack();
      await make({ runAddon }).connect(input({ replace: true, url: 'https://other.example.com' }));
      expect(addonCalls[0].input).toEqual({
        url: 'https://other.example.com',
        access: 'read',
        local: false,
        workspace_url: 'https://other.example.com/',
        key_ro: 'ro-key',
        key_rw: 'rw-key',
      });
    });

    it('turns TWENTY_MCP_ENABLED on and owes a reload when it was off, as crm.sh add does', async () => {
      hookStack();
      fs.writeFileSync(path.join(root, '.env'), 'TWENTY_MCP_ENABLED=0\n');
      await make({ runAddon }).connect(input({ replace: true }));
      expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('TWENTY_MCP_ENABLED=1\n');
      expect(pendingChanges()).toEqual(['Connect crm-work (look things up)']);
    });

    it('returns the check failure and changes nothing else', async () => {
      hookStack();
      fs.writeFileSync(path.join(root, '.env'), 'TWENTY_MCP_ENABLED=0\n');
      const refused = async (options: AddonScriptRun): Promise<AddonScriptOutcome> => {
        addonCalls.push(options);
        return { kind: 'error', error: 'login_refused', message: 'Twenty rejects key_rw (HTTP 401)', step: 'check', logTail: [], lines: [] };
      };
      expect(await make({ runAddon: refused }).connect(input({ replace: true }))).toMatchObject({
        ok: false,
        reason: 'rejected',
        key: 'RW',
      });
      expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('TWENTY_MCP_ENABLED=0\n');
      expect(pendingChanges()).toEqual([]);
    });

    it('stores the workspace’s id and own address from Twenty, asked with the pasted key', async () => {
      hookStack();
      const scriptCalls: Array<{ script: string; args: string[]; input?: string }> = [];
      const recording: TwentyServiceDeps['runScript'] = async (script, args, options) => {
        scriptCalls.push({ script: path.basename(script), args, input: options.input });
        return 0;
      };
      const asked: Array<{ url: string; auth: string }> = [];
      const fetch = (async (url: string, init: RequestInit) => {
        asked.push({ url, auth: (init.headers as Record<string, string>).authorization });
        return Response.json({
          data: { currentWorkspace: { id: WS_ID, workspaceUrls: { subdomainUrl: 'https://acme.crm.example.com', customUrl: null } } },
        });
      }) as unknown as typeof globalThis.fetch;
      await make({ runAddon, runScript: recording, fetch }).connect(input({ replace: true, keyRw: 'new-rw' }));
      expect(asked).toEqual([{ url: 'https://crm.example.com/metadata', auth: 'Bearer new-rw' }]);
      expect(scriptCalls).toEqual([
        {
          script: 'addon.sh',
          args: ['configure', 'twenty', '--instance', 'work'],
          input: JSON.stringify({ workspace_id: WS_ID, workspace_url: 'https://acme.crm.example.com/' }),
        },
      ]);
    });

    it('connects all the same when Twenty can’t say which workspace the key is for', async () => {
      hookStack();
      const fetch = (async () => new Response('nope', { status: 401 })) as unknown as typeof globalThis.fetch;
      expect(await make({ runAddon, fetch }).connect(input({ replace: true }))).toEqual({ ok: true, checks: [] });
    });

    it('a new connect still runs crm.sh add', async () => {
      hookStack();
      await make({ runAddon }).connect(input({ slug: 'sales' }));
      expect(addonCalls).toEqual([]);
      expect(calls[0].args).toEqual(['add', '--slug', 'sales', '--url', 'https://crm.example.com']);
    });

    it('before stack v0.3.18 runs crm.sh add --force with the stored browser address', async () => {
      await make({ runAddon }).connect(input({ replace: true }));
      expect(addonCalls).toEqual([]);
      expect(calls[0].args).toEqual(['add', '--slug', 'work', '--url', 'https://crm.example.com', '--force']);
      expect(calls[0].env.TWENTY_WORKSPACE_URL).toBe('https://crm.example.com/acme/');
    });
  });

  it('connect while an install runs rejects with the busy message', async () => {
    let release!: () => void;
    const held = runExclusive(() => new Promise<void>((resolve) => (release = resolve)));
    const service = make();
    await expect(service.connect(input())).rejects.toThrow('An add-on install is already running.');
    await expect(service.disconnect('work')).rejects.toThrow('An add-on install is already running.');
    await expect(service.setAccess('work', 'read')).rejects.toThrow('An add-on install is already running.');
    expect(calls).toEqual([]);
    release();
    await held;
  });

  it('refuses mutations without a stack root', async () => {
    await expect(make({ root: () => null }).connect(input())).rejects.toThrow(
      'The agent stack folder could not be found.'
    );
  });
});
