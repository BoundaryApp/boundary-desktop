/**
 * Stack contract: the pinned release's `scripts/upgrade.sh --no-start --json` and its hooks, run
 * through Boundary's runner as a local pin move runs them (stackUpgradeHooks.ts). Runs only under
 * `bun run test:stack`, and needs the stack checkout (BOUNDARY_ASSISTANT_ROOT, else the sibling
 * `../assistant`) with the pinned tag. It needs no running stack: the tag's tree is extracted to
 * a temp folder and `docker` is a stub that records its calls.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import { runLocalScript } from '../../stackHost/localScript';
import { runStackUpgradeHooks, withoutKeptPinNotices } from '../stackUpgradeHooks';
import { defaultStackRoot } from './stackHarness';

const FROM = 'v0.3.17';
const checkout = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();

function hasTag(): boolean {
  if (!checkout) return false;
  try {
    execFileSync('git', ['-C', checkout, 'rev-parse', '--verify', '--quiet', `${SOVEREIGN_AGENT_STACK_VERSION}^{commit}`], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

const STUB_DOCKER = `#!/bin/bash
echo "docker $* | project=\${COMPOSE_PROJECT_NAME:-}" >> "$STUB_LOG"
if [[ "$1" == compose && "$2" == config ]]; then echo "name: \${COMPOSE_PROJECT_NAME:-default}"; fi
if [[ "$*" == *pg_dump* && -z "\${STUB_DUMP_FAIL:-}" ]]; then echo "-- dump"; fi
if [[ "$*" == *pg_tables* ]]; then echo "\${STUB_TABLES:-0}"; fi
if [[ "$*" == *"--entrypoint tar"* && -z "\${STUB_TAR_FAIL:-}" ]]; then echo "tar"; fi
exit 0
`;

describe.skipIf(!hasTag())(`upgrade.sh at ${SOVEREIGN_AGENT_STACK_VERSION} through Boundary's runner`, () => {
  let dir: string;
  let tree: string;
  let log: string;

  const setEnv = (key: string, value: string) => {
    const file = path.join(tree, '.env');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => !l.startsWith(`${key}=`));
    fs.writeFileSync(file, [...lines, `${key}=${value}`, ''].join('\n'));
  };

  const run = (extraEnv: NodeJS.ProcessEnv = {}, from = FROM) =>
    runStackUpgradeHooks({
      from,
      to: SOVEREIGN_AGENT_STACK_VERSION,
      runScript: (script, args, options) => runLocalScript(tree, script, args, options),
      env: {
        ...process.env,
        PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
        // What StackCommands.scriptEnv sets for Boundary's own install.
        COMPOSE_PROJECT_NAME: 'boundary-upgrade-test',
        COMPOSE_PROFILES: 'core,crm',
        STUB_LOG: log,
        ...extraEnv,
      },
    });

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-upgrade-'));
    tree = path.join(dir, 'tree');
    log = path.join(dir, 'docker.log');
    fs.mkdirSync(tree);
    fs.mkdirSync(path.join(dir, 'bin'));
    execFileSync('bash', ['-c', `git -C "$1" archive "$2" | tar -x -C "$3"`, 'archive', checkout!, SOVEREIGN_AGENT_STACK_VERSION, tree]);
    fs.writeFileSync(path.join(dir, 'bin', 'docker'), STUB_DOCKER, { mode: 0o755 });
    // Boundary syncs every image pin from .env.example before the hooks run (stackImagePins.ts).
    fs.copyFileSync(path.join(tree, '.env.example'), path.join(tree, '.env'));
    fs.mkdirSync(path.join(tree, 'data', 'hermes'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'data', 'hermes', 'state.db'), 'x');
  }, 60_000);

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("runs the hook without starting the stack, in Boundary's project, and skips the Hermes copy after the pin sync", async () => {
    fs.rmSync(log, { force: true });
    setEnv('TWENTY_LOCAL_ENABLED', '0');
    const done = await run();
    expect(done).toMatchObject({ from: FROM, to: SOVEREIGN_AGENT_STACK_VERSION, needsUser: [] });
    expect(done.hooks).toContain(SOVEREIGN_AGENT_STACK_VERSION);
    expect(done.notices.length).toBeGreaterThan(0);
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    expect(calls).not.toMatch(/compose (\S+ )*up -d$/m);
    for (const line of calls.trim().split('\n').filter(Boolean)) expect(line).toMatch(/project=boundary-upgrade-test$/);
    expect(fs.readdirSync(path.join(tree, 'data')).filter((n) => n.startsWith('hermes.bak-'))).toEqual([]);
  }, 60_000);

  it('says which image pins it kept, in the words Boundary leaves out for its own', async () => {
    const file = path.join(tree, '.env');
    const before = fs.readFileSync(file, 'utf8');
    try {
      setEnv('TWENTY_LOCAL_ENABLED', '0');
      setEnv('N8N_IMAGE', `n8nio/n8n:99.0.0@sha256:${'a'.repeat(64)}`);
      const { notices } = await run();
      const others = notices.filter(({ message }) => !message.startsWith('N8N_IMAGE='));
      expect(others.length).toBeLessThan(notices.length);
      expect(withoutKeptPinNotices(notices, new Set(['N8N_IMAGE']))).toEqual(others);
      expect(withoutKeptPinNotices(notices, new Set())).toEqual(notices);
    } finally {
      fs.writeFileSync(file, before);
    }
  }, 60_000);

  it('dumps the local Twenty database and reports twenty-crm-init', async () => {
    setEnv('TWENTY_LOCAL_ENABLED', '1');
    const store = path.join(tree, 'data', 'addons', 'twenty', 'instances');
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'main.json'), '{"slug":"main","local": true}\n');
    fs.rmSync(log, { force: true });
    const done = await run();
    expect(done.needsUser.map((n) => n.id)).toEqual(['twenty-crm-init']);
    expect(fs.readFileSync(log, 'utf8')).toMatch(/compose --profile core --profile crm exec -T twenty-db pg_dump/);
    // v0.3.18 dumps before Twenty v2.60.3, v0.3.22 before v2.71.0 and v0.3.26 before v2.75.3; the stub `docker` runs no
    // container, so each hook finds twenty-server off the new image.
    expect(fs.readdirSync(path.join(tree, 'data', 'twenty', 'backups')).sort()).toEqual([
      expect.stringMatching(/^twenty-before-v2\.60\.3-\d{4}-\d{2}-\d{2}\.sql$/),
      expect.stringMatching(/^twenty-before-v2\.71\.0-\d{4}-\d{2}-\d{2}\.sql$/),
      expect.stringMatching(/^twenty-before-v2\.75\.3-\d{4}-\d{2}-\d{2}\.sql$/),
    ]);
  }, 60_000);

  // A managed pin move removes every container before the hooks run (stopBoundaryContainersForUpgrade),
  // so v0.3.26 has to find this data without one.
  describe('data v0.3.26 migrates, with no container left', () => {
    const backups = () => path.join(tree, 'data', 'backups');
    const backupNames = () => (fs.existsSync(backups()) ? fs.readdirSync(backups()).sort() : []);
    const vault = () => path.join(tree, 'data', 'addons', 'bitwarden', 'vaultwarden');
    let envBefore: string;

    beforeEach(() => {
      envBefore = fs.readFileSync(path.join(tree, '.env'), 'utf8');
      setEnv('TWENTY_LOCAL_ENABLED', '0');
    });

    afterEach(() => {
      fs.writeFileSync(path.join(tree, '.env'), envBefore);
      for (const made of [backups(), path.join(tree, 'data', 'db'), vault()]) fs.rmSync(made, { recursive: true, force: true });
    });

    it('starts the database to dump Vikunja, and makes no dump when it has no tables', async () => {
      setEnv('VIKUNJA_LOCAL_ENABLED', '1');
      fs.mkdirSync(path.join(tree, 'data', 'db'), { recursive: true });
      await run({}, 'v0.3.25');
      expect(backupNames()).toEqual([]);
      fs.writeFileSync(log, '');
      await run({ STUB_TABLES: '12' }, 'v0.3.25');
      expect(fs.readFileSync(log, 'utf8')).toMatch(/ up .*postgres-db/);
      expect(backupNames()).toEqual([expect.stringMatching(/^vikunja-before-2\.9\.1-\d{4}-\d{2}-\d{2}\.sql$/)]);
    }, 60_000);

    it('copies the local web vault, and stops the upgrade when it can\'t', async () => {
      fs.mkdirSync(vault(), { recursive: true });
      await expect(run({ STUB_TAR_FAIL: '1' })).rejects.toMatchObject({
        reason: 'command_failed',
        message: expect.stringMatching(/couldn't back up Vaultwarden's data/),
      });
      expect(backupNames()).toEqual([]);
      await run();
      expect(backupNames()).toEqual([expect.stringMatching(/^vaultwarden-before-1\.38\.0-\d{4}-\d{2}-\d{2}\.tar$/)]);
    }, 120_000);

    // Boundary's overlay binds data/n8n in place of the n8n_storage volume the hook looks for.
    // backupStackDataBeforeUpgrade (stackDataBackup.ts) copies that folder on the same pin move.
    it('makes no n8n copy, which Boundary makes itself', async () => {
      setEnv('AUTOMATION_ENABLED', '1');
      fs.writeFileSync(log, '');
      // From v0.3.25, so the lookup in the log is v0.3.26's and not an older hook's.
      await run({}, 'v0.3.25');
      expect(backupNames()).toEqual([]);
      expect(fs.readFileSync(log, 'utf8')).toMatch(/com\.docker\.compose\.volume=n8n_storage/);
    }, 60_000);
  });

  it('stops with the error line when the dump fails', async () => {
    fs.rmSync(path.join(tree, 'data', 'twenty', 'backups'), { recursive: true, force: true });
    await expect(run({ STUB_DUMP_FAIL: '1' })).rejects.toMatchObject({
      reason: 'command_failed',
      message: expect.stringMatching(/pg_dump of twenty-db failed/),
    });
  }, 60_000);
});
