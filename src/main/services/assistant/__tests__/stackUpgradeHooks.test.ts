import { describe, expect, it, vi } from 'vitest';
import type { RunScriptOptions } from '../../stackHost/types';
import { SCRIPT_TIMED_OUT } from '../../stackHost/localScript';
import {
  parseUpgradeLine,
  runPendingLocalUpgrade,
  runStackUpgradeHooks,
  StackUpgradeError,
  stackVersionForRef,
  withoutKeptPinNotices,
  type PendingUpgradeDeps,
} from '../stackUpgradeHooks';
import { SOVEREIGN_AGENT_STACK_REF, SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';

// Lines as upgrade.sh --json prints them at stack v0.3.18 (scripts/lib/json-lines.sh).
const HOOK_RUNNING = '{"phase":"setup","step":"hook","status":"running","target":"v0.3.18"}';
const HOOK_DONE = '{"phase":"setup","step":"hook","status":"done","target":"v0.3.18"}';
const DONE =
  '{"phase":"done","from":"v0.3.17","to":"v0.3.18","hooks":["v0.3.18"],' +
  '"needs_user":[{"id":"twenty-crm-init","message":"Twenty is now v2.60.3. Run make crm-init ROTATE=1.","version":"v0.3.18"}],' +
  '"notices":[{"message":"Hermes Agent is now v0.23.2.","version":"v0.3.18"}]}';
const ERROR =
  '{"phase":"error","error":"command_failed","step":"hook","message":"upgrade hook v0.3.18 failed: error: pg_dump of twenty-db failed","logTail":["starting twenty-db for the dump","error: pg_dump of twenty-db failed"]}';

/** A runScript that prints `stdout` lines and exits with `code`, recording its call. */
function fakeRunScript(stdout: string[], code = 0, stderr: string[] = []) {
  const calls: Array<{ script: string; args: string[]; options: RunScriptOptions }> = [];
  const run = vi.fn(async (script: string, args: string[], options: RunScriptOptions) => {
    calls.push({ script, args, options });
    for (const line of stdout) options.onStdout(line);
    for (const line of stderr) options.onStderr(line);
    return code;
  });
  return { run, calls };
}

describe('stackVersionForRef', () => {
  it('knows the current pin and the ones before it', () => {
    expect(stackVersionForRef(SOVEREIGN_AGENT_STACK_REF)).toBe(SOVEREIGN_AGENT_STACK_VERSION);
    expect(stackVersionForRef('3e11babf21f65ccff18d4f3dbaf72a4697a2da8f')).toBe('v0.3.17');
    expect(stackVersionForRef('not-a-pin')).toBeNull();
  });
});

describe('parseUpgradeLine', () => {
  it('reads setup, done and error lines and ignores other output', () => {
    expect(parseUpgradeLine(HOOK_RUNNING)).toEqual({ phase: 'setup', step: 'hook', status: 'running', target: 'v0.3.18' });
    expect(parseUpgradeLine(DONE)).toEqual({
      phase: 'done',
      result: {
        from: 'v0.3.17',
        to: 'v0.3.18',
        hooks: ['v0.3.18'],
        needsUser: [{ id: 'twenty-crm-init', message: 'Twenty is now v2.60.3. Run make crm-init ROTATE=1.', version: 'v0.3.18' }],
        notices: [{ message: 'Hermes Agent is now v0.23.2.', version: 'v0.3.18' }],
      },
    });
    expect(parseUpgradeLine(ERROR)).toMatchObject({ phase: 'error', reason: 'command_failed', step: 'hook' });
    expect(parseUpgradeLine('Upgrade hook v0.3.18')).toBeNull();
    expect(parseUpgradeLine('[1,2]')).toBeNull();
  });
});

describe('runStackUpgradeHooks', () => {
  it('runs upgrade.sh without starting the stack and returns its done line', async () => {
    const { run, calls } = fakeRunScript([HOOK_RUNNING, HOOK_DONE, DONE]);
    const progress: string[] = [];
    const done = await runStackUpgradeHooks({
      from: 'v0.3.17',
      to: 'v0.3.18',
      runScript: run,
      env: { COMPOSE_PROJECT_NAME: 'boundary-assistant' },
      onProgress: (m) => progress.push(m),
    });
    expect(calls[0].script).toBe('scripts/upgrade.sh');
    expect(calls[0].args).toEqual(['--from', 'v0.3.17', '--to', 'v0.3.18', '--no-start', '--json']);
    expect(calls[0].options.env).toEqual({ COMPOSE_PROJECT_NAME: 'boundary-assistant' });
    expect(done.hooks).toEqual(['v0.3.18']);
    expect(done.needsUser.map((n) => n.id)).toEqual(['twenty-crm-init']);
    expect(progress).toEqual(['Running the agent stack’s v0.3.18 upgrade steps…']);
  });

  it('rejects with the error line and its log tail', async () => {
    const { run } = fakeRunScript([HOOK_RUNNING, ERROR], 4);
    const error = await runStackUpgradeHooks({ from: 'v0.3.17', to: 'v0.3.18', runScript: run, env: {} }).catch((e) => e);
    expect(error).toBeInstanceOf(StackUpgradeError);
    expect(error.message).toMatch(/pg_dump of twenty-db failed/);
    expect(error.logTail).toContain('starting twenty-db for the dump');
  });

  it('rejects an exit without a done line, and a timeout', async () => {
    const quiet = fakeRunScript([], 1, ['bash: scripts/upgrade.sh: No such file or directory']);
    await expect(runStackUpgradeHooks({ from: 'v0.3.17', to: 'v0.3.18', runScript: quiet.run, env: {} })).rejects.toThrow(
      /exited with code 1: bash: scripts\/upgrade.sh: No such file/
    );
    const zeroNoDone = fakeRunScript([HOOK_RUNNING], 0);
    await expect(runStackUpgradeHooks({ from: 'v0.3.17', to: 'v0.3.18', runScript: zeroNoDone.run, env: {} })).rejects.toThrow(
      /exited with code 0/
    );
    const slow = fakeRunScript([HOOK_RUNNING], SCRIPT_TIMED_OUT);
    await expect(
      runStackUpgradeHooks({ from: 'v0.3.17', to: 'v0.3.18', runScript: slow.run, env: {}, timeoutMs: 120_000 })
    ).rejects.toMatchObject({ reason: 'timed_out', message: 'upgrade.sh timed out after 2 minutes' });
  });
});

// As `pin` in upgrades/lib.sh writes it at stack v0.3.25; stackUpgradeHooks.stack.test.ts runs the real one.
const keptPin = (key: string, value: string, shipped: string) => ({
  message: `${key}=${value} in .env is kept; this release ships ${shipped}.`,
  version: 'v0.3.22',
});
const N8N_KEPT = keptPin('N8N_IMAGE', `n8nio/n8n:2.50.16@sha256:${'a'.repeat(64)}`, 'n8nio/n8n:2.50.8');
const OLLAMA_KEPT = keptPin('OLLAMA_IMAGE', 'ollama/ollama:0.41.0', 'ollama/ollama:0.40.12');

describe('withoutKeptPinNotices', () => {
  const other = { message: 'N8N_IMAGE changed its volume layout.', version: 'v0.3.22' };

  it('drops the notice about a key Boundary kept, and no other', () => {
    expect(withoutKeptPinNotices([N8N_KEPT, OLLAMA_KEPT, other], new Set(['N8N_IMAGE']))).toEqual([OLLAMA_KEPT, other]);
  });

  it('drops nothing when Boundary kept nothing', () => {
    expect(withoutKeptPinNotices([N8N_KEPT, other], new Set())).toEqual([N8N_KEPT, other]);
  });
});

describe('runPendingLocalUpgrade', () => {
  const pendingMove = {
    from: { ref: '3e11babf21f65ccff18d4f3dbaf72a4697a2da8f', version: 'v0.3.17' },
    to: { ref: SOVEREIGN_AGENT_STACK_REF, version: 'v0.3.18' },
  };

  function deps(overrides: Partial<PendingUpgradeDeps> = {}) {
    const script = fakeRunScript([HOOK_RUNNING, HOOK_DONE, DONE]);
    const finish = vi.fn(async () => undefined);
    const saveResult = vi.fn();
    const log = vi.fn();
    const scriptEnv = vi.fn(async () => ({ COMPOSE_PROJECT_NAME: 'boundary-assistant' }));
    const all: PendingUpgradeDeps = {
      pending: () => pendingMove,
      hasUpgradeScript: async () => true,
      runScript: script.run,
      scriptEnv,
      finish,
      saveResult,
      log,
      keptPins: new Set(),
      now: () => new Date('2026-11-21T12:00:00Z'),
      ...overrides,
    };
    return { all, script, finish, saveResult, log, scriptEnv };
  }

  it('does nothing without a pending move', async () => {
    const d = deps({ pending: () => null });
    expect(await runPendingLocalUpgrade(d.all)).toBeNull();
    expect(d.script.run).not.toHaveBeenCalled();
    expect(d.finish).not.toHaveBeenCalled();
  });

  it('runs the hooks with the script env, keeps the result, and asks for a full bootstrap', async () => {
    const d = deps();
    const result = await runPendingLocalUpgrade(d.all);
    expect(d.script.calls[0].options.env).toEqual({ COMPOSE_PROJECT_NAME: 'boundary-assistant' });
    expect(d.script.calls[0].args.slice(0, 4)).toEqual(['--from', 'v0.3.17', '--to', 'v0.3.18']);
    expect(result).toEqual({
      from: 'v0.3.17',
      to: 'v0.3.18',
      at: '2026-11-21T12:00:00.000Z',
      needsUser: [{ id: 'twenty-crm-init', message: 'Twenty is now v2.60.3. Run make crm-init ROTATE=1.', version: 'v0.3.18' }],
      notices: [{ message: 'Hermes Agent is now v0.23.2.', version: 'v0.3.18' }],
    });
    expect(d.saveResult).toHaveBeenCalledWith(result);
    expect(d.finish).toHaveBeenCalledWith({ hermesBootstrapForce: true });
    expect(d.log).toHaveBeenCalledWith(
      'stack upgrade hooks finished',
      expect.objectContaining({ hooks: ['v0.3.18'], needsUser: ['twenty-crm-init'] })
    );
  });

  it('leaves out the notice about an image key Boundary kept', async () => {
    const done = JSON.stringify({ phase: 'done', from: 'v0.3.17', to: 'v0.3.18', hooks: ['v0.3.18'], needs_user: [], notices: [N8N_KEPT, OLLAMA_KEPT] });
    const d = deps({ runScript: fakeRunScript([done]).run, keptPins: new Set(['N8N_IMAGE']) });
    expect((await runPendingLocalUpgrade(d.all))?.notices).toEqual([OLLAMA_KEPT]);
    expect(d.saveResult).toHaveBeenCalledWith(expect.objectContaining({ notices: [OLLAMA_KEPT] }));
  });

  it('asks for no bootstrap when no hook ran', async () => {
    const d = deps({
      runScript: fakeRunScript(['{"phase":"done","from":"v0.3.17","to":"v0.3.18","hooks":[],"needs_user":[],"notices":[]}']).run,
    });
    await runPendingLocalUpgrade(d.all);
    expect(d.finish).toHaveBeenCalledWith({ hermesBootstrapForce: false });
  });

  it('leaves the move pending when a hook fails, so the next start runs it again', async () => {
    const d = deps({ runScript: fakeRunScript([HOOK_RUNNING, ERROR], 4).run });
    await expect(runPendingLocalUpgrade(d.all)).rejects.toThrow(/pg_dump/);
    expect(d.finish).not.toHaveBeenCalled();
    expect(d.saveResult).not.toHaveBeenCalled();
    expect(d.log).toHaveBeenCalledWith(
      'stack upgrade hooks failed',
      expect.objectContaining({ reason: 'command_failed', logTail: expect.arrayContaining(['starting twenty-db for the dump']) })
    );
  });

  it('lets a move from an unknown release, or to a tree without upgrade.sh, through without hooks', async () => {
    const unknown = deps({ pending: () => ({ ...pendingMove, from: { ref: 'dev-ref', version: null } }) });
    expect(await runPendingLocalUpgrade(unknown.all)).toBeNull();
    expect(unknown.script.run).not.toHaveBeenCalled();
    expect(unknown.finish).toHaveBeenCalledWith({ hermesBootstrapForce: false });
    expect(unknown.log).toHaveBeenCalledWith('stack upgrade hooks skipped', expect.objectContaining({ reason: 'unknown_from' }));

    const noScript = deps({ hasUpgradeScript: async () => false });
    expect(await runPendingLocalUpgrade(noScript.all)).toBeNull();
    expect(noScript.script.run).not.toHaveBeenCalled();
    expect(noScript.log).toHaveBeenCalledWith('stack upgrade hooks skipped', expect.objectContaining({ reason: 'no_upgrade_sh' }));
  });
});
