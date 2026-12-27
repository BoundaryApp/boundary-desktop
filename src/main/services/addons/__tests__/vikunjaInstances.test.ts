import { describe, expect, it, vi } from 'vitest';
import type { AddonScriptOutcome, PlainOutcome } from '../addonScript';
import {
  VIKUNJA_CONNECT_COPY,
  connectVikunjaInstance,
  disconnectVikunjaInstance,
  vikunjaConnectInput,
  vikunjaOpenTarget,
  type VikunjaInstanceDeps,
} from '../vikunjaInstances';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import type { VikunjaConnectInput } from '../../../../shared/types/addons';
import { THIS_HOST } from '../../../thisHost';

// addon.sh on stack main 13f4732: `connect vikunja --instance <slug> [--force] --json` reads
// {url, access, token_ro?, token_rw?} on stdin, runs todo.sh connect (step check), stores the
// instance (register) and reloads. Errors are one `error` line: exists (exit 2) without --force,
// or the hook's code. `disconnect` of an unknown slug is not_found.

const done = (fields: Record<string, unknown> = {}): AddonScriptOutcome => ({ kind: 'done', done: { phase: 'done', ...fields }, lines: [] });
const error = (code: string, message = '', step: string | null = 'check'): AddonScriptOutcome => ({
  kind: 'error',
  error: code,
  message,
  step,
  logTail: [],
  lines: [],
});

interface Call {
  kind: 'run' | 'plain' | 'enable';
  args: string[];
  input?: Record<string, unknown>;
  secretKeys?: readonly string[];
}

function fake(options: { on?: boolean; connect?: AddonScriptOutcome; disconnect?: AddonScriptOutcome; enable?: AddonScriptOutcome; configure?: number } = {}) {
  const calls: Call[] = [];
  const log = vi.fn();
  const afterChange = vi.fn(async () => undefined);
  const files = createFakeStackFiles({
    'stack:.env': `VIKUNJA_MCP_ENABLED=${options.on === false ? 0 : 1}\nVIKUNJA_LOCAL_ENABLED=${options.on === false ? 0 : 1}\n`,
  });
  const deps: VikunjaInstanceDeps = {
    run: async (_script, args, opts = {}) => {
      calls.push({ kind: 'run', args, input: opts.input, secretKeys: opts.secretKeys });
      if (args[0] === 'connect') return options.connect ?? done({ mcp: ['todos-team'] });
      if (args[0] === 'disconnect') return options.disconnect ?? done();
      throw new Error(`unexpected ${args.join(' ')}`);
    },
    plain: async (args, opts = {}): Promise<PlainOutcome> => {
      calls.push({ kind: 'plain', args, input: opts.input, secretKeys: opts.secretKeys });
      return { code: options.configure ?? 0, stdout: '', stderrTail: options.configure ? ['configure failed'] : [] };
    },
    files: () => files,
    enable: async () => {
      calls.push({ kind: 'enable', args: [] });
      return options.enable ?? done();
    },
    exclusive: (work) => work(),
    afterChange,
    log,
  };
  return { deps, calls, log, afterChange };
}

const input = (fields: Partial<VikunjaConnectInput> = {}): VikunjaConnectInput => ({
  slug: 'team',
  url: 'https://todos.example.com',
  access: 'write',
  tokenRo: '',
  tokenRw: 'rw-secret',
  replace: false,
  ...fields,
});

describe('vikunjaConnectInput', () => {
  it('refuses main, a bad slug, a URL that isn’t plain http(s) and a missing token', () => {
    expect(() => vikunjaConnectInput(input({ slug: 'main' }))).toThrow(`main is ${THIS_HOST}’s server. Pick another name.`);
    expect(() => vikunjaConnectInput(input({ slug: 'Team' }))).toThrow();
    expect(() => vikunjaConnectInput(input({ url: 'ftp://x' }))).toThrow();
    expect(() => vikunjaConnectInput(input({ url: 'https://u:p@x' }))).toThrow();
    expect(() => vikunjaConnectInput(input({ url: 'not a url' }))).toThrow();
    expect(() => vikunjaConnectInput(input({ url: 'HTTPS://todos.example.com' }))).toThrow();
    expect(() => vikunjaConnectInput(input({ url: 'http:todos.example.com' }))).toThrow();
    expect(() => vikunjaConnectInput(input({ tokenRw: '' }))).toThrow();
    expect(() => vikunjaConnectInput(input({ access: 'read', tokenRo: ' ' }))).toThrow();
    expect(() => vikunjaConnectInput({ ...input(), access: 'admin' })).toThrow();
    expect(() => vikunjaConnectInput(null)).toThrow();
  });

  it('trims the URL and tokens and leaves the path for the stack', () => {
    expect(vikunjaConnectInput(input({ url: '  https://todos.example.com/api/v2/mcp/ ', tokenRw: ' rw-secret\n' }))).toEqual(
      input({ url: 'https://todos.example.com/api/v2/mcp/' })
    );
  });
});

describe('connectVikunjaInstance', () => {
  it('connects with the add-on on: one connect, tokens on stdin only, then afterChange', async () => {
    const { deps, calls, afterChange } = fake();
    expect(await connectVikunjaInstance(deps, input())).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['connect', 'vikunja', '--instance', 'team', '--json']);
    expect(JSON.stringify(calls[0].input)).toBe('{"url":"https://todos.example.com","access":"write","token_rw":"rw-secret"}');
    expect(calls[0].secretKeys).toEqual(['token_ro', 'token_rw']);
    expect(afterChange).toHaveBeenCalledTimes(1);
  });

  it('adds --force to replace', async () => {
    const { deps, calls } = fake();
    await connectVikunjaInstance(deps, input({ replace: true }));
    expect(calls[0].args).toEqual(['connect', 'vikunja', '--instance', 'team', '--force', '--json']);
  });

  it('gives the table’s line for a refused token and changes nothing else', async () => {
    const { deps, calls, afterChange } = fake({ connect: error('login_refused', 'Vikunja rejects token_rw (HTTP 401)') });
    expect(await connectVikunjaInstance(deps, input())).toEqual({
      ok: false,
      reason: 'login_refused',
      message: VIKUNJA_CONNECT_COPY.login_refused,
      saved: false,
    });
    expect(calls.map((c) => c.args[0] ?? c.kind)).toEqual(['connect']);
    expect(afterChange).not.toHaveBeenCalled();
  });

  it('names an unverified certificate', async () => {
    const { deps } = fake({ connect: error('certificate_untrusted', "can't verify the certificate of Vikunja at https://todos.example.com: curl exit 60") });
    expect(await connectVikunjaInstance(deps, input())).toEqual({
      ok: false,
      reason: 'certificate_untrusted',
      message: VIKUNJA_CONNECT_COPY.certificate_untrusted,
      saved: false,
    });
  });

  it('passes exists through, and the stack’s line for codes the table lacks', async () => {
    expect(await connectVikunjaInstance(fake({ connect: error('exists', 'vikunja already has an instance team', null) }).deps, input())).toEqual({
      ok: false,
      reason: 'exists',
      message: 'A list store with that name is already connected.',
      saved: false,
    });
    // Stack v0.3.21 names bad input bad_input; older trees said bad_value.
    for (const code of ['bad_input', 'bad_value'] as const) {
      expect(await connectVikunjaInstance(fake({ connect: error(code, 'access must be read or write') }).deps, input())).toEqual({
        ok: false,
        reason: code,
        message: 'access must be read or write',
        saved: false,
      });
    }
    expect(await connectVikunjaInstance(fake({ connect: error('busy', 'another add-on run holds the lock') }).deps, input())).toEqual({
      ok: false,
      reason: 'failed',
      message: 'busy: another add-on run holds the lock',
      saved: false,
    });
  });

  it('turns a remote-only Todo lists on: connect, configure local false, enable', async () => {
    const { deps, calls, afterChange } = fake({ on: false });
    expect(await connectVikunjaInstance(deps, input())).toEqual({ ok: true });
    expect(calls.map((c) => [c.kind, ...c.args])).toEqual([
      ['run', 'connect', 'vikunja', '--instance', 'team', '--json'],
      ['plain', 'configure', 'vikunja'],
      ['enable'],
    ]);
    expect(calls[1].input).toEqual({ local: false });
    expect(afterChange).toHaveBeenCalledTimes(1);
  });

  it('disconnects again when the remote-only enable fails', async () => {
    const { deps, calls, afterChange } = fake({ on: false, enable: error('compose_failed', 'docker compose up failed', 'start') });
    expect(await connectVikunjaInstance(deps, input())).toEqual({
      ok: false,
      reason: 'failed',
      message: 'compose_failed: docker compose up failed',
      saved: false,
    });
    expect(calls.at(-1)?.args).toEqual(['disconnect', 'vikunja', '--instance', 'team', '--json']);
    expect(afterChange).not.toHaveBeenCalled();
  });

  it('disconnects again when the remote-only configure fails', async () => {
    const { deps, calls } = fake({ on: false, configure: 1 });
    const result = await connectVikunjaInstance(deps, input());
    expect(result).toMatchObject({ ok: false, reason: 'failed', saved: false });
    expect(calls.map((c) => c.kind)).toEqual(['run', 'plain', 'run']);
    expect(calls.at(-1)?.args[0]).toBe('disconnect');
  });

  it('disconnects again when a remote-only connect stored the instance and then failed', async () => {
    const { deps, calls } = fake({ on: false, connect: error('reload_failed', 'hermes reload failed', 'reload') });
    expect(await connectVikunjaInstance(deps, input())).toMatchObject({ ok: false, reason: 'failed', saved: false });
    expect(calls.map((c) => c.args[0])).toEqual(['connect', 'disconnect']);
  });

  it('reports the store saved when the reload failed with the add-on already on', async () => {
    const { deps, calls } = fake({ connect: error('reload_failed', 'hermes reload failed', 'reload') });
    expect(await connectVikunjaInstance(deps, input())).toMatchObject({ ok: false, reason: 'failed', saved: true });
    expect(calls.map((c) => c.args[0])).toEqual(['connect']);
  });

  it('reports the store saved when a failed first Get could not undo it', async () => {
    for (const disconnect of [error('busy', 'locked', null), error('timeout', 'slow', null)]) {
      const reload = fake({ on: false, connect: error('reload_failed', 'x', 'reload'), disconnect });
      expect(await connectVikunjaInstance(reload.deps, input())).toMatchObject({ ok: false, saved: true });
      expect(JSON.stringify(reload.log.mock.calls)).toContain(disconnect.kind === 'error' ? disconnect.error : '');
      const enable = fake({ on: false, enable: error('compose_failed', 'x', 'start'), disconnect });
      expect(await connectVikunjaInstance(enable.deps, input())).toMatchObject({ ok: false, saved: true });
      const configure = fake({ on: false, configure: 1, disconnect });
      expect(await connectVikunjaInstance(configure.deps, input())).toMatchObject({ ok: false, saved: true });
    }
  });

  it('counts a not_found undo as removed', async () => {
    const { deps } = fake({ on: false, enable: error('compose_failed', 'x', 'start'), disconnect: error('not_found', 'gone', null) });
    expect(await connectVikunjaInstance(deps, input())).toMatchObject({ ok: false, saved: false });
  });

  it('logs no token or address', async () => {
    for (const f of [fake(), fake({ on: false, enable: error('compose_failed', 'x', 'start') }), fake({ connect: error('login_refused') })]) {
      await connectVikunjaInstance(f.deps, input({ tokenRo: 'ro-secret', tokenRw: 'rw-secret' }));
      const logged = JSON.stringify(f.log.mock.calls);
      for (const secret of ['rw-secret', 'ro-secret', 'todos.example.com']) expect(logged).not.toContain(secret);
    }
  });
});

describe('disconnectVikunjaInstance', () => {
  it('counts not_found as done and calls afterChange', async () => {
    const { deps, calls, afterChange } = fake({ disconnect: error('not_found', 'vikunja has no instance team', null) });
    await disconnectVikunjaInstance(deps, 'team');
    expect(calls[0].args).toEqual(['disconnect', 'vikunja', '--instance', 'team', '--json']);
    expect(afterChange).toHaveBeenCalledTimes(1);
  });

  it('throws another failure', async () => {
    const { deps, afterChange } = fake({ disconnect: error('busy', 'locked', null) });
    await expect(disconnectVikunjaInstance(deps, 'team')).rejects.toThrow('locked');
    expect(afterChange).not.toHaveBeenCalled();
  });
});

describe('vikunjaOpenTarget', () => {
  const files = (url: string) =>
    createFakeStackFiles({ 'userContent:addons/vikunja/instances/team.json': JSON.stringify({ url, access: 'write' }) });

  it('opens a remote store at its stored URL without the MCP path', async () => {
    expect(await vikunjaOpenTarget(files('https://todos.example.com/api/v2/mcp/'), 'team')).toBe('https://todos.example.com');
    expect(await vikunjaOpenTarget(files('http://10.0.0.4:3456/'), 'team')).toBe('http://10.0.0.4:3456');
  });

  it('refuses a stored URL that isn’t plain http(s), and an unknown slug', async () => {
    expect(await vikunjaOpenTarget(files('file:///etc/passwd'), 'team')).toBeNull();
    expect(await vikunjaOpenTarget(files('https://u:p@todos.example.com'), 'team')).toBeNull();
    expect(await vikunjaOpenTarget(files('https://todos.example.com'), 'gone')).toBeNull();
  });
});
