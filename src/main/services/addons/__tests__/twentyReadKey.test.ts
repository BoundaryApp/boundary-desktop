import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonId } from '../../../../shared/types/addons';
import type { StackCommands } from '../../stackHost/types';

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
import { REMOTE_OWNER_LOGIN_TEXT } from '../crmKeys';
import { pendingChanges } from '../pendingRestart';
import { createTwentyService } from '../twentyService';
import { readKeyName } from '../twentyReadKey';
import { HOSTED_SETTINGS, LOCAL_SETTINGS, twentyWorkspacesDir, writeTwentyWorkspace } from './twentyStoreFixtures';
import { THIS_HOST } from '../../../thisHost';

const TOKEN = 'eyJ-read-token-abc';
const PASSWORD = 'owner-password-xyz';
const owner = { email: 'owner@example.com', password: PASSWORD };

type Call = { script: string; args: string[]; env: NodeJS.ProcessEnv; input?: string };
type Answer = { code: number; stdout?: string[]; stderr?: string[] };

describe('making a hosted workspace’s read-only key', () => {
  let root: string;
  let dir: string;
  let calls: Call[];
  let answers: { create: Answer; configure: Answer; revoke: Answer; secret: Answer };
  let remote: boolean;
  let fetchImpl: typeof fetch;
  let asked: Array<{ url: string; body: string }>;

  const runScript: StackCommands['runScript'] = async (script, args, options) => {
    calls.push({ script, args, env: options.env ?? {}, input: options.input });
    const action = script.endsWith('crm.sh') ? (args[1] as 'create' | 'revoke') : (args[0] as 'configure' | 'secret');
    const answer = answers[action];
    for (const line of answer.stdout ?? []) options.onStdout?.(line);
    for (const line of answer.stderr ?? []) options.onStderr?.(line);
    return answer.code;
  };

  const service = () =>
    createTwentyService({
      root: () => root,
      baseEnv: async () => ({ PATH: '/usr/bin' }),
      runScript,
      run: async () => ({ code: 0, lines: [] }),
      remote: () => remote,
      fetch: (async (url: string, init: RequestInit) => {
        asked.push({ url, body: String(init.body) });
        return fetchImpl(url, init);
      }) as unknown as typeof fetch,
    });

  const writeCrm = (text: string) => {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'crm.sh'), text);
  };

  beforeEach(() => {
    pending.list = [];
    calls = [];
    remote = false;
    answers = {
      create: { code: 0, stdout: [JSON.stringify({ phase: 'done', id: 'k1', token: TOKEN })] },
      configure: { code: 0, stdout: ['{"flags": {}}'] },
      revoke: { code: 0, stdout: [JSON.stringify({ phase: 'done' })] },
      secret: { code: 0, stdout: ['rw-key'] },
    };
    asked = [];
    // A Twenty this Mac can't reach: the workspace id lookup stores nothing.
    fetchImpl = async () => {
      throw new TypeError('fetch failed');
    };
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'twenty-read-key-'));
    dir = twentyWorkspacesDir(root);
    writeCrm('      --owner-stdin) owner_stdin=1; shift ;;\nkey_finish() {');
    writeTwentyWorkspace(dir, 'work', { ...HOSTED_SETTINGS, access: 'write' }, { keyRw: 'rw-key' });
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const scripts = () => calls.map((c) => `${path.basename(c.script)} ${c.args[0]}`);

  it('mints a read key named for the workspace and stores it as the workspace’s key_ro', async () => {
    expect(await service().makeReadKey('work', owner)).toEqual({ ok: true });
    expect(scripts()).toEqual(['crm.sh key', 'addon.sh configure']);
    const [create, configure] = calls;
    expect(create.args).toEqual([
      'key',
      'create',
      '--name',
      'Boundary read-only key (crm-work)',
      '--access',
      'read',
      '--slug',
      'work',
      '--owner-stdin',
      '--json',
    ]);
    expect(JSON.parse(create.input ?? '{}')).toEqual(owner);
    expect(configure.args).toEqual(['configure', 'twenty', '--instance', 'work']);
    expect(JSON.parse(configure.input ?? '{}')).toEqual({ key_ro: TOKEN });
    expect(pendingChanges()).toEqual(['Add a read-only key to crm-work']);
  });

  it('never puts the owner’s password in an argument or the environment on a v0.3.20 tree', async () => {
    await service().makeReadKey('work', owner);
    for (const call of calls) {
      expect(call.args.join(' ')).not.toContain(PASSWORD);
      expect(JSON.stringify(call.env)).not.toContain(PASSWORD);
    }
  });

  it('revokes the minted key when the stack can’t store it', async () => {
    answers.configure = { code: 2, stderr: ['error: key_ro: bad value'] };
    const result = await service().makeReadKey('work', owner);
    expect(result).toEqual({ ok: false, message: 'The agent stack couldn’t store the new read-only key.' });
    expect(scripts()).toEqual(['crm.sh key', 'addon.sh configure', 'crm.sh key']);
    expect(calls[2].args.slice(0, 4)).toEqual(['key', 'revoke', '--id', 'k1']);
    expect(JSON.parse(calls[2].input ?? '{}')).toEqual(owner);
    expect(pendingChanges()).toEqual([]);
  });

  it('names the key it couldn’t revoke', async () => {
    answers.configure = { code: 2 };
    answers.revoke = { code: 4, stdout: [JSON.stringify({ phase: 'error', error: 'server_unreachable', message: 'x' })] };
    expect(await service().makeReadKey('work', owner)).toEqual({
      ok: false,
      message: 'The agent stack couldn’t store the new read-only key.',
      leftKey: readKeyName('work'),
    });
  });

  it('returns the sign-in refusal and mints nothing', async () => {
    answers.create = { code: 4, stdout: [JSON.stringify({ phase: 'error', error: 'login_refused', message: 'no' })] };
    expect(await service().makeReadKey('work', owner)).toEqual({ ok: false, message: 'Twenty refused the owner’s sign-in.' });
    expect(scripts()).toEqual(['crm.sh key']);
  });

  it('says the certificate couldn’t be verified rather than that Twenty isn’t answering', async () => {
    const message =
      "can't verify the certificate of Twenty at https://acme.crm.example.com: unable to get local issuer certificate";
    answers.create = { code: 4, stdout: [JSON.stringify({ phase: 'error', error: 'certificate_untrusted', step: null, message, logTail: [] })] };
    const result = await service().makeReadKey('work', owner);
    expect(result).toEqual({ ok: false, message: expect.stringContaining('couldn’t verify the HTTPS certificate') });
    expect(scripts()).toEqual(['crm.sh key']);
  });

  it('signs in without reading the workspace first, and says to connect again when the stack can’t pick it', async () => {
    answers.create = { code: 4, stdout: [JSON.stringify({ phase: 'error', error: 'ambiguous_workspace', message: 'x' })] };
    expect(await service().makeReadKey('work', owner)).toEqual({
      ok: false,
      message:
        'That owner can enter more than one workspace on this server, so the agent stack can’t tell which one is crm-work. Connect crm-work again with a working read-write key so Boundary can store which workspace it is, then try again.',
    });
    expect(scripts()).toEqual(['crm.sh key']);
    expect(asked).toEqual([]);
  });

  it('refuses a workspace that already has a read-only key, has no read-write key, is local or is gone', async () => {
    writeTwentyWorkspace(dir, 'both', HOSTED_SETTINGS, { keyRw: 'rw', keyRo: 'ro' });
    writeTwentyWorkspace(dir, 'reader', HOSTED_SETTINGS);
    writeTwentyWorkspace(dir, 'main', LOCAL_SETTINGS, { keyRw: 'rw' });
    const twenty = service();
    expect(await twenty.makeReadKey('both', owner)).toEqual({ ok: false, message: 'crm-both already has a read-only key.' });
    expect(await twenty.makeReadKey('reader', owner)).toEqual({ ok: false, message: 'crm-reader has no read-write key.' });
    expect(await twenty.makeReadKey('main', owner)).toEqual({ ok: false, message: `crm-main is ${THIS_HOST}’s Twenty.` });
    expect(await twenty.makeReadKey('gone', owner)).toEqual({ ok: false, message: 'crm-gone isn’t connected any more.' });
    expect(calls).toEqual([]);
  });

  it('refuses an older stack on another computer before signing in', async () => {
    writeCrm('cmd_key() {');
    remote = true;
    expect(await service().makeReadKey('work', owner)).toEqual({ ok: false, message: REMOTE_OWNER_LOGIN_TEXT });
    expect(calls).toEqual([]);
  });

  it('holds the add-on lock until the key is stored', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let configured = false;
    const slowRun: StackCommands['runScript'] = async (script, args, options) => {
      if (script.endsWith('crm.sh')) await gate;
      else if (args[0] === 'configure') configured = true;
      return runScript(script, args, options);
    };
    const twenty = createTwentyService({
      root: () => root,
      baseEnv: async () => ({ PATH: '/usr/bin' }),
      runScript: slowRun,
      run: async () => ({ code: 0, lines: [] }),
      remote: () => false,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const making = twenty.makeReadKey('work', owner);
    await expect(runExclusive(async (): Promise<void> => undefined)).rejects.toThrow();
    release();
    expect(await making).toEqual({ ok: true });
    expect(configured).toBe(true);
    await expect(runExclusive(async () => 'free')).resolves.toBe('free');
  });
});
