/**
 * Stack contract: Bitwarden accounts from Boundary (ADR 0031 §1, spec phase 8, CR 0028).
 *
 * The first part runs Boundary's Bitwarden service against the stack's real `addon.sh` and
 * `vault.sh` in a scratch copy of the stack's scripts, with a stub broker: a `docker` on PATH
 * that answers the broker's `ps`, restart and `broker.cli accounts`, as the stack's own
 * `scripts/test-bitwarden-connect.sh` does. It connects a manual account, reads `status --json`,
 * checks a refused key writes nothing, saves a login with `save-login` (CR 0049 R3; the stub answers
 * for the export in `hermes` and for `broker.save_login`), and disconnects. Then it pins the lines the add-on fakes
 * copy (addonShOutput.ts): remove refused while the add-on is on, and the disable and remove done
 * lines. It writes only to a temp folder.
 *
 * The second part needs the running stack with `BITWARDEN_ENABLED=1`: it opens a new chat on the
 * default profile and finds `bitwarden_request_access` among its tools. It changes nothing.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isAddonScriptFailure } from '../../../../shared/types/addons';
import { runAddonScript, runScriptJson, type AddonScriptOutcome } from '../../addons/addonScript';
import { addonDone, addonRemoveRefusal } from '../../addons/__tests__/addonShOutput';
import { bitwardenOffered, createBitwardenService, readBitwardenEnabled, type BitwardenService } from '../../addons/bitwardenAddon';
import { ensureBitwardenFolders } from '../../addons/bitwardenFolders';
import { HermesGatewaySession } from '../hermes/hermesGatewaySession';
import { defaultStackRoot, probeStack, skipNote } from './stackHarness';
import { localRunScript } from '../../stackHost/localScript';
import { localStackFiles } from '../../stackHost/localStackHost';

const stackRoot = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot() || '';
const hasTree = Boolean(stackRoot) && (await bitwardenOffered(localStackFiles({ stackRoot, userContentRoot: () => `${stackRoot}/data` })));
const hasPython = spawnSync('python3', ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)']).status === 0;
const treeNote = !hasTree
  ? ' (skipped: the stack tree has no Bitwarden accounts as instances, CR 0028)'
  : !hasPython
    ? ' (skipped: needs python3 3.9 or later on the host)'
    : '';

// From v0.3.20 vault.sh's broker_running asks `compose ps --status running --services` for the
// exact service name (svc_running in scripts/lib/env.sh); older trees ask `ps` with the service.
const DOCKER_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB/log"
case " $* " in
  *" ps "*bitwarden-broker*) echo cid-broker; exit 0 ;;
  *" ps --status running --services "*) printf 'bitwarden-broker\\nhermes\\n'; exit 0 ;;
  *" hermes /opt/hermes/.venv/bin/python - "*) cat > /dev/null; exit "$(cat "$STUB/export-exit")" ;;
  *" broker.save_login "*) cat > /dev/null; cat "$STUB/save-answer"; exit "$(cat "$STUB/save-exit")" ;;
  *" --force-recreate bitwarden-broker"*) exit 0 ;;
  *" broker.cli accounts "*) cat "$STUB/accounts" 2>/dev/null; exit 0 ;;
  *" exec -T bitwarden-broker sh -c "*)
    for a do last="$a"; done
    rm -rf "$STUB_DATA/bw/\${last#/data/bw/}"; exit 0 ;;
esac
exit 0
`;

const CLIENT_ID = `user.synthetic-${process.pid}`;
const SECRET = `synthetic-secret-${process.pid}-Kx4`;

describe.skipIf(!hasTree || !hasPython)(`Bitwarden accounts against a stub broker${treeNote}`, () => {
  let tmp = '';
  let root = '';
  let stub = '';
  let service: BitwardenService;
  let addonSh: (args: string[]) => Promise<AddonScriptOutcome>;

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bitwarden-stack-')));
    root = path.join(tmp, 'stack');
    stub = path.join(tmp, 'stub');
    for (const dir of [path.join(root, 'scripts', 'lib'), path.join(tmp, 'bin'), stub, path.join(tmp, 'hosttmp')]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // sync-profiles.sh: disable runs it after writing the flags.
    for (const script of ['addon.sh', 'vault.sh', 'sync-profiles.sh']) fs.copyFileSync(path.join(stackRoot, 'scripts', script), path.join(root, 'scripts', script));
    // All of scripts/lib, not a list of files: the two scripts source more of it with each
    // stack version (v0.3.16's addon.sh added stack-lock.sh).
    fs.cpSync(path.join(stackRoot, 'scripts', 'lib'), path.join(root, 'scripts', 'lib'), { recursive: true });
    // save-login reads this program on the host and pipes it into hermes (v0.3.25).
    const exporter = path.join('compose', 'hermes', 'vault_export_login.py');
    if (fs.existsSync(path.join(stackRoot, exporter))) fs.cpSync(path.join(stackRoot, exporter), path.join(root, exporter));
    fs.cpSync(path.join(stackRoot, 'addons'), path.join(root, 'addons'), { recursive: true });
    fs.copyFileSync(path.join(stackRoot, 'docker-compose.yml'), path.join(root, 'docker-compose.yml'));
    fs.writeFileSync(path.join(root, '.env'), 'COMPOSE_PROJECT_NAME=bwboundary\nBITWARDEN_ENABLED=1\n');
    fs.writeFileSync(path.join(tmp, 'bin', 'docker'), DOCKER_STUB, { mode: 0o755 });

    const env: NodeJS.ProcessEnv = {
      PATH: `${path.join(tmp, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: process.env.HOME,
      TMPDIR: path.join(tmp, 'hosttmp'),
      STACK_PYTHON: 'host',
      STUB: stub,
      STUB_DATA: path.join(root, 'data', 'addons', 'bitwarden'),
      VAULT_BROKER_WAIT: '0',
    };
    addonSh = (args) => runAddonScript({ runScript: localRunScript(root), env, script: 'addon.sh', args, timeoutMs: 120_000 });
    service = createBitwardenService({
      files: localStackFiles({ stackRoot: root, userContentRoot: () => path.join(root, 'data') }),
      run: (script, args, options = {}) => runAddonScript({ runScript: localRunScript(root), env, script, args, timeoutMs: 120_000, ...options }),
      runJson: (script, args) => runScriptJson({ runScript: localRunScript(root), env, script, args, timeoutMs: 60_000 }),
      exclusive: (work) => work(),
      ensureFolders: () => ensureBitwardenFolders({ root, dataRoot: path.join(root, 'data') }, { ...process.env, BITWARDEN_HOST_DATA_DIR: '' }),
      log: () => undefined,
    });
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const input = {
    slug: 'home',
    server: { kind: 'us' as const },
    scope: 'folder:Agent',
    unlock: 'manual' as const,
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    replace: false,
  };
  // From stack v0.3.14 vault.sh keeps an account's key in secrets/<slug>/ under the add-on's
  // data folder, where the broker reads it, not in compose/bitwarden/accounts/<slug>.env.
  const secretsDir = () => path.join(root, 'data', 'addons', 'bitwarden', 'secrets', 'home');
  const storeEntry = () => path.join(root, 'data', 'addons', 'bitwarden', 'instances', 'home.json');

  it('a refused API key ends with login_refused and leaves nothing behind', { timeout: 120_000 }, async () => {
    fs.writeFileSync(path.join(stub, 'accounts'), 'home\tcloud\tfolder\terror\tauth\t0\t\n');
    expect(await service.connect(input)).toMatchObject({ ok: false, error: 'login_refused' });
    expect(fs.existsSync(secretsDir())).toBe(false);
    expect(fs.existsSync(storeEntry())).toBe(false);
  });

  it('connects a manual account with the key on stdin only, and status reads it locked', { timeout: 120_000 }, async () => {
    fs.writeFileSync(path.join(stub, 'accounts'), 'home\tcloud\tfolder\tlocked\t-\t1\t\n');
    const result = await service.connect(input);
    if (isAddonScriptFailure(result)) throw new Error(`connect: ${result.error}: ${result.message}`);
    expect(result.message).toContain('home');
    // The key reached the secrets folder through stdin, readable by its owner only.
    const secretFile = path.join(secretsDir(), 'client_secret');
    expect(fs.readFileSync(secretFile, 'utf8').trim()).toBe(SECRET);
    expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);
    // The store entry holds the settings without the transient secrets.
    const entry = fs.readFileSync(storeEntry(), 'utf8');
    expect(entry).not.toContain(SECRET);
    expect(entry).not.toContain(CLIENT_ID);
    // No docker argv carried the key.
    const log = fs.readFileSync(path.join(stub, 'log'), 'utf8');
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain(CLIENT_ID);

    const overview = await service.refresh();
    expect(overview.accounts).toEqual([
      expect.objectContaining({ slug: 'home', mode: 'cloud', scope: 'folder:Agent', unlock: 'manual', state: 'locked', error: null, canDisconnect: true }),
    ]);
  });

  const login = {
    account: 'home',
    handle: 'vault_0123456789ab',
    profile: 'default',
    origin: 'https://new.example.com',
    identifier: 'sam@example.com',
    replace: false,
  };
  /** What the export in `hermes` and `broker.save_login` end with (their exit codes at v0.3.25). */
  const answers = (exportExit: number, saveExit = 0, answer: Record<string, unknown> = {}) => {
    fs.writeFileSync(path.join(stub, 'export-exit'), String(exportExit));
    fs.writeFileSync(path.join(stub, 'save-exit'), String(saveExit));
    fs.writeFileSync(path.join(stub, 'save-answer'), `${JSON.stringify(answer)}\n`);
  };

  it('saves a login with the lines and error names Boundary reads', { timeout: 120_000 }, async (ctx) => {
    if ((await service.saveAccounts()).length === 0) ctx.skip('the stack tree has no vault.sh save-login, CR 0049 R3');
    const item = 'bwbroker:home/item-1';
    answers(0, 0, { handle: item, created: true });
    expect(await service.saveLogin(login)).toEqual({ ok: true, handle: item, created: true });
    answers(0, 0, { handle: item, created: false });
    expect(await service.saveLogin({ ...login, replace: true })).toEqual({ ok: true, handle: item, created: false });
    answers(0, 4, { error: 'already_saved', handle: item });
    expect(await service.saveLogin(login)).toEqual({ ok: false, error: 'already_saved', handle: item });

    const failure = async (...args: Parameters<typeof answers>) => {
      answers(...args);
      const result = await service.saveLogin(login);
      return result.ok === false ? result.error : 'saved';
    };
    expect(await failure(3, 5)).toBe('unknown_handle');
    expect(await failure(0, 2)).toBe('account_locked');
    expect(await failure(0, 6)).toBe('login_changed');
    expect(await failure(0, 1)).toBe('unavailable');
    expect(await service.saveLogin({ ...login, handle: 'bwbroker:home/1' })).toMatchObject({ ok: false, error: 'bad_input' });
    expect(await service.saveLogin({ ...login, account: 'gone' })).toMatchObject({ ok: false, error: 'not_found' });

    // The broker is told what the person approved, so it can refuse a login that changed since.
    const saves = fs.readFileSync(path.join(stub, 'log'), 'utf8').split('\n').filter((line) => line.includes('broker.save_login'));
    expect(saves[0]).toContain('--expect-origin https://new.example.com --expect-identifier sam@example.com');
    expect(saves[0]).not.toContain('--replace');
    expect(saves[1]).toContain('--replace');
  });

  it('disconnects it and passes on the reminder to revoke the key', { timeout: 120_000 }, async () => {
    const result = await service.disconnect('home');
    if (isAddonScriptFailure(result)) throw new Error(`disconnect: ${result.error}: ${result.message}`);
    expect(result.message).toMatch(/revoke/i);
    expect(fs.existsSync(secretsDir())).toBe(false);
    expect(fs.existsSync(storeEntry())).toBe(false);
  });

  it('refuses remove while the add-on is on, with the refusal the fakes return', { timeout: 120_000 }, async () => {
    const outcome = await addonSh(['remove', 'bitwarden', '--delete-data', '--json']);
    const { logTail: _fakeTail, ...expected } = addonRemoveRefusal('bitwarden') as Extract<AddonScriptOutcome, { kind: 'error' }>;
    expect(outcome).toMatchObject(expected);
  });

  it('ends disable and remove with the done lines the fakes return', { timeout: 120_000 }, async () => {
    const disabled = await addonSh(['disable', 'bitwarden', '--json']);
    expect(disabled.kind === 'done' ? disabled.done : disabled).toEqual((addonDone('bitwarden', 'disable') as Extract<AddonScriptOutcome, { kind: 'done' }>).done);
    const removed = await addonSh(['remove', 'bitwarden', '--delete-data', '--json']);
    expect(removed.kind === 'done' ? removed.done : removed).toEqual((addonDone('bitwarden', 'remove') as Extract<AddonScriptOutcome, { kind: 'done' }>).done);
  });
});

const probe = await probeStack();
const liveRoot = probe.ok ? probe.target.root : '';
const liveFiles = localStackFiles({ stackRoot: liveRoot, userContentRoot: () => `${liveRoot}/data` });
const liveOn = probe.ok && (await bitwardenOffered(liveFiles)) && (await readBitwardenEnabled(liveFiles));

describe.skipIf(!probe.ok)(`Bitwarden tools in a new chat${skipNote(probe)}`, () => {
  const session = new HermesGatewaySession();

  afterAll(() => session.dispose());

  it.skipIf(!liveOn)(
    `a new chat on the default profile lists bitwarden_request_access${liveOn ? '' : ' (skipped: BITWARDEN_ENABLED isn’t 1 in the stack under test)'}`,
    { timeout: 120_000 },
    async () => {
      const client = await session.ensureConnected();
      const created = (await client.request('session.create', { close_on_disconnect: true })) as { session_id: string };
      try {
        const shown = (await client.request('tools.show', { session_id: created.session_id })) as {
          sections?: Array<{ tools?: Array<{ name?: string }> }>;
        };
        const names = (shown.sections ?? []).flatMap((s) => (s.tools ?? []).map((t) => t.name));
        expect(names).toContain('bitwarden_request_access');
      } finally {
        await client.request('session.close', { session_id: created.session_id }).catch((): undefined => undefined);
      }
    }
  );
});
