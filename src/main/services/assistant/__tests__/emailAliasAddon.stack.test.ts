/**
 * Stack contract: the Email aliases add-on (CR 0049 R1, stack v0.3.24).
 *
 * Runs Boundary's connect, list, turn off, turn on, delete and disconnect against the stack's real
 * `addon.sh` and `alias.sh` in a scratch copy of its scripts, with the stack's own stub SimpleLogin
 * server (`scripts/lib/fake_alias_service.py`) and a `docker` on PATH that does nothing. It writes
 * only to a temp folder, starts no container and needs no alias account. The stub stands in for the
 * service, so nothing here shows that a real SimpleLogin or addy.io account works.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAddonScript } from '../../addons/addonScript';
import { emailAliasAvailable, readAliasAccounts } from '../../addons/emailAliasAddon';
import { changeAlias, connectAliasAccount, disconnectAliasAccount, listAliases, type AliasDeps } from '../../addons/emailAliases';
import { localRunScript } from '../../stackHost/localScript';
import { localStackFiles } from '../../stackHost/localStackHost';
import { defaultStackRoot } from './stackHarness';

const stackRoot = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot() || '';
const hasTree =
  Boolean(stackRoot) && (await emailAliasAvailable(localStackFiles({ stackRoot, userContentRoot: () => `${stackRoot}/data` })));
const hasPython = spawnSync('python3', ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)']).status === 0;
const note = !hasTree
  ? ' (skipped: the stack tree has no email-alias add-on)'
  : !hasPython
    ? ' (skipped: needs python3 3.9 or later on the host)'
    : '';

const KEY = `synthetic-key-${process.pid}-Kx4`;
/** Serves the stub with one alias the stack made and one it didn't, until stdin closes. */
const STUB = `
import json, sys
sys.path.insert(0, sys.argv[1])
import fake_alias_service as f
fake = f.start("simplelogin", sys.argv[2])
mine = fake.add_alias(note="Created by the assistant stack for news.example.com on 2026-12-01")
own = fake.add_alias(note="my own alias")
print(json.dumps({"url": fake.url, "mine": mine["id"], "own": own["id"]}), flush=True)
sys.stdin.read()
`;

describe.skipIf(!hasTree || !hasPython)(`Email aliases against a stub SimpleLogin${note}`, () => {
  let tmp = '';
  let root = '';
  let server: ChildProcess | null = null;
  let stub = { url: '', mine: '', own: '' };
  let deps: AliasDeps;
  const logged: string[] = [];

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'alias-stack-')));
    root = path.join(tmp, 'stack');
    for (const dir of [path.join(root, 'scripts'), path.join(root, 'compose'), path.join(tmp, 'bin'), path.join(tmp, 'hosttmp')]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // addon.sh reloads Hermes through vault.sh after it stores or removes an account.
    for (const script of ['addon.sh', 'alias.sh', 'vault.sh']) {
      fs.copyFileSync(path.join(stackRoot, 'scripts', script), path.join(root, 'scripts', script));
    }
    for (const dir of ['scripts/lib', 'addons', 'compose/alias-mcp']) {
      fs.cpSync(path.join(stackRoot, dir), path.join(root, dir), { recursive: true });
    }
    fs.copyFileSync(path.join(stackRoot, 'docker-compose.yml'), path.join(root, 'docker-compose.yml'));
    fs.writeFileSync(path.join(root, '.env'), 'COMPOSE_PROJECT_NAME=aliasboundary\nEMAIL_ALIAS_ENABLED=1\n');
    fs.writeFileSync(path.join(tmp, 'bin', 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const child = spawn('python3', ['-c', STUB, path.join(root, 'scripts', 'lib'), KEY], { stdio: ['pipe', 'pipe', 'ignore'] });
    server = child;
    stub = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += String(chunk);
        if (out.includes('\n')) resolve(JSON.parse(out));
      });
      child.on('error', reject);
      child.on('exit', (code) => reject(new Error(`the stub stopped with code ${code}`)));
    });

    const env: NodeJS.ProcessEnv = {
      PATH: `${path.join(tmp, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: process.env.HOME,
      TMPDIR: path.join(tmp, 'hosttmp'),
      STACK_PYTHON: 'host',
      // The stack's own test switch: the stub listens on 127.0.0.1, which alias_api.py refuses.
      ALIAS_ALLOW_LOOPBACK: '1',
    };
    const files = localStackFiles({ stackRoot: root, userContentRoot: () => path.join(root, 'data') });
    deps = {
      run: (script, args, options = {}) =>
        runAddonScript({ runScript: localRunScript(root), env, script, args, timeoutMs: 60_000, ...options }),
      files: () => files,
      enable: () => Promise.reject(new Error('the add-on is on, so nothing should enable it')),
      exclusive: (work) => work(),
      log: (message, data) => logged.push(JSON.stringify([message, data])),
    };
  }, 60_000);

  afterAll(() => {
    server?.stdin?.end();
    server?.kill();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const input = (apiKey: string, replace = false) =>
    ({ slug: 'home', service: 'simplelogin', url: stub.url, apiKey, domain: '', replace }) as const;

  it('stores nothing for a wrong key', { timeout: 60_000 }, async () => {
    expect(await connectAliasAccount(deps, input('wrong-key'))).toMatchObject({ ok: false, reason: 'login_refused', saved: false });
    expect(await readAliasAccounts(deps.files())).toEqual([]);
  });

  it('connects, and refuses the same name without Replace', { timeout: 60_000 }, async () => {
    expect(await connectAliasAccount(deps, input(KEY))).toEqual({ ok: true });
    expect(await readAliasAccounts(deps.files())).toEqual([
      { slug: 'home', service: 'simplelogin', host: new URL(stub.url).host, domain: '' },
    ]);
    const stored = fs.readFileSync(path.join(root, 'data/addons/email-alias/instances/home.json'), 'utf8');
    expect(stored).not.toContain(KEY);
    expect(await connectAliasAccount(deps, input(KEY))).toMatchObject({ ok: false, reason: 'exists', saved: false });
    expect(await connectAliasAccount(deps, input(KEY, true))).toEqual({ ok: true });
  });

  it('lists only the stack’s aliases, turns one off and on, and deletes it', { timeout: 60_000 }, async () => {
    const [alias, ...others] = await listAliases(deps, 'home');
    expect(others).toEqual([]);
    expect(alias).toMatchObject({ id: stub.mine, origin: 'news.example.com', created: '2026-12-01', enabled: true });
    await changeAlias(deps, 'home', stub.mine, 'disable');
    expect((await listAliases(deps, 'home'))[0]!.enabled).toBe(false);
    await changeAlias(deps, 'home', stub.mine, 'enable');
    expect((await listAliases(deps, 'home'))[0]!.enabled).toBe(true);
    await expect(changeAlias(deps, 'home', stub.own, 'delete')).rejects.toThrow('no longer on the service');
    await changeAlias(deps, 'home', stub.mine, 'delete');
    expect(await listAliases(deps, 'home')).toEqual([]);
    expect(logged.join('\n')).not.toMatch(new RegExp(`${KEY}|news\\.example\\.com|${alias!.address}`));
  });

  it('disconnects, twice', { timeout: 60_000 }, async () => {
    await disconnectAliasAccount(deps, 'home');
    expect(await readAliasAccounts(deps.files())).toEqual([]);
    await expect(disconnectAliasAccount(deps, 'home')).resolves.toBeUndefined();
    await expect(listAliases(deps, 'home')).rejects.toThrow('isn’t connected any more');
  });
});
