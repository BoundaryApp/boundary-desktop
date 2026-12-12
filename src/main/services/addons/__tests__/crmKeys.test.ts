import { describe, expect, it } from 'vitest';
import type { StackCommands, StackFiles } from '../../stackHost/types';
import type { StackScripts } from '../addonInstances';
import {
  checkOwnerLogin,
  createMemberKey,
  CrmKeyError,
  keyJsonLinesAvailable,
  listMemberKeys,
  OWNER_LOGIN_PROBE,
  ownerLoginTransport,
  ownerStdinAvailable,
  REMOTE_OWNER_LOGIN_TEXT,
  revokeMemberKey,
} from '../crmKeys';

type Call = { script: string; args: string[]; env: NodeJS.ProcessEnv; input?: string };

function fakeStack(stdout: string[], code = 0, env: NodeJS.ProcessEnv = { PATH: '/usr/bin' }): { stack: StackScripts; calls: Call[] } {
  const calls: Call[] = [];
  const runScript: StackCommands['runScript'] = async (script, args, options) => {
    calls.push({ script, args, env: options.env ?? {}, input: options.input });
    for (const line of stdout) options.onStdout?.(line);
    return code;
  };
  return { stack: { runScript, env }, calls };
}

const TOKEN = 'eyJ-member-token-abc';
const PASSWORD = 'owner-password-xyz';
const owner = { email: 'owner@example.com', password: PASSWORD };

describe('createMemberKey', () => {
  it('runs crm.sh key create on this Mac’s Twenty and returns the key', async () => {
    const { stack, calls } = fakeStack([JSON.stringify({ id: 'k1', token: TOKEN })]);
    await expect(createMemberKey(stack, { name: 'Ada · Team', access: 'write' })).resolves.toEqual({ id: 'k1', token: TOKEN });
    expect(calls[0].script).toBe('scripts/crm.sh');
    expect(calls[0].args).toEqual(['key', 'create', '--name', 'Ada · Team', '--access', 'write', '--slug', 'main']);
    expect(calls[0].env.TWENTY_OWNER_PASSWORD).toBeUndefined();
  });

  it('passes a hosted owner’s login in the environment only', async () => {
    const { stack, calls } = fakeStack([JSON.stringify({ id: 'k1', token: TOKEN })]);
    await createMemberKey(stack, { slug: 'acme', owner, name: 'Ada', access: 'read' });
    expect(calls[0].args).toEqual(['key', 'create', '--name', 'Ada', '--access', 'read', '--slug', 'acme']);
    expect(calls[0].env).toMatchObject({ PATH: '/usr/bin', TWENTY_OWNER_EMAIL: 'owner@example.com', TWENTY_OWNER_PASSWORD: PASSWORD });
    expect(calls[0].args.join(' ')).not.toContain(PASSWORD);
  });

  it('sends a hosted owner’s login on stdin with --owner-stdin, and nowhere else (CR 0025 R4)', async () => {
    const { stack, calls } = fakeStack([JSON.stringify({ id: 'k1', token: TOKEN })]);
    await createMemberKey(stack, { slug: 'acme', owner, ownerStdin: true, name: 'Ada', access: 'read' });
    expect(calls[0].args).toEqual(['key', 'create', '--name', 'Ada', '--access', 'read', '--slug', 'acme', '--owner-stdin']);
    expect(JSON.parse(calls[0].input ?? '')).toEqual(owner);
    expect(calls[0].env.TWENTY_OWNER_EMAIL).toBeUndefined();
    expect(calls[0].env.TWENTY_OWNER_PASSWORD).toBeUndefined();
    expect(calls[0].args.join(' ')).not.toContain(PASSWORD);
  });

  it('sends nothing on stdin for main, even when asked to', async () => {
    const { stack, calls } = fakeStack([JSON.stringify({ id: 'k1', token: TOKEN })]);
    await createMemberKey(stack, { owner, ownerStdin: true, name: 'Ada', access: 'read' });
    expect(calls[0].args).not.toContain('--owner-stdin');
    expect(calls[0].input).toBe('');
  });

  it('never sends a login for main, nor one already in the environment', async () => {
    const { stack, calls } = fakeStack([JSON.stringify({ id: 'k1', token: TOKEN })], 0, {
      TWENTY_OWNER_EMAIL: 'stale@example.com',
      TWENTY_OWNER_PASSWORD: 'stale',
    });
    await createMemberKey(stack, { owner, name: 'Ada', access: 'read' });
    expect(calls[0].env.TWENTY_OWNER_EMAIL).toBeUndefined();
    expect(calls[0].env.TWENTY_OWNER_PASSWORD).toBeUndefined();
  });

  it('names each stack error code, in its own words', async () => {
    for (const code of ['local_off', 'login_refused', 'no_permission', 'unreachable', 'no_role', 'ambiguous_workspace', 'failed'] as const) {
      const { stack } = fakeStack([JSON.stringify({ error: code, message: `Twenty said ${PASSWORD}` })], 4);
      const error = await createMemberKey(stack, { name: 'Ada', access: 'read' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CrmKeyError);
      expect((error as CrmKeyError).reason).toBe(code);
      expect((error as CrmKeyError).message).not.toContain(PASSWORD);
    }
  });

  it('is usage for a refused call, failed for an unknown code and unexpected otherwise', async () => {
    await expect(createMemberKey(fakeStack([], 1).stack, { name: 'Ada', access: 'read' })).rejects.toMatchObject({ reason: 'usage' });
    await expect(
      createMemberKey(fakeStack([JSON.stringify({ error: 'new_code', message: 'x' })], 4).stack, { name: 'Ada', access: 'read' })
    ).rejects.toMatchObject({ reason: 'failed' });
    await expect(createMemberKey(fakeStack([], 124).stack, { name: 'Ada', access: 'read' })).rejects.toMatchObject({ reason: 'unexpected' });
    await expect(createMemberKey(fakeStack([JSON.stringify({ id: 'k1' })]).stack, { name: 'Ada', access: 'read' })).rejects.toMatchObject({
      reason: 'unexpected',
    });
  });
});

describe('revokeMemberKey', () => {
  it('runs crm.sh key revoke by id', async () => {
    const { stack, calls } = fakeStack([]);
    await revokeMemberKey(stack, { id: 'k1' });
    expect(calls[0].args).toEqual(['key', 'revoke', '--id', 'k1', '--slug', 'main']);
  });

  it('names an unknown id not_found', async () => {
    const { stack } = fakeStack([JSON.stringify({ error: 'not_found', message: 'no key k9' })], 4);
    await expect(revokeMemberKey(stack, { id: 'k9' })).rejects.toMatchObject({ reason: 'not_found' });
  });
});

describe('listMemberKeys', () => {
  it('lists the active keys with a name', async () => {
    const { stack, calls } = fakeStack([
      JSON.stringify({ id: 'k1', name: 'Ada', revoked: false }),
      JSON.stringify({ id: 'k2', name: 'Ada', revoked: true }),
      'not json',
    ]);
    await expect(listMemberKeys(stack, { name: 'Ada' })).resolves.toEqual([{ id: 'k1', name: 'Ada' }]);
    expect(calls[0].args).toEqual(['key', 'list', '--name', 'Ada', '--json', '--slug', 'main']);
  });
});

describe('a hosted owner’s sign-in (CR 0025 R3)', () => {
  it('goes in the environment of every key command, never in its arguments', async () => {
    const { stack, calls } = fakeStack([]);
    await revokeMemberKey(stack, { slug: 'acme', owner, id: 'k1' });
    await listMemberKeys(stack, { slug: 'acme', owner, name: 'Ada' });
    for (const call of calls) {
      expect(call.env).toMatchObject({ TWENTY_OWNER_EMAIL: owner.email, TWENTY_OWNER_PASSWORD: PASSWORD });
      expect(call.args.join(' ')).not.toContain(PASSWORD);
      expect(call.args.join(' ')).not.toContain(owner.email);
    }
  });

  it('never reaches a thrown message, whatever the stack printed', async () => {
    for (const code of [1, 4, 124]) {
      const { stack } = fakeStack([JSON.stringify({ error: 'login_refused', message: `refused ${owner.email} ${PASSWORD}` })], code);
      const error = (await createMemberKey(stack, { slug: 'acme', owner, name: 'Ada', access: 'read' }).catch((e: unknown) => e)) as Error;
      expect(error).toBeInstanceOf(CrmKeyError);
      expect(`${error.message} ${error.stack ?? ''}`).not.toContain(PASSWORD);
      expect(error.message).not.toContain(owner.email);
    }
  });

  it('is checked by listing keys under a name no key has', async () => {
    const { stack, calls } = fakeStack([]);
    await checkOwnerLogin(stack, { slug: 'acme', owner });
    expect(calls[0].args).toEqual(['key', 'list', '--name', OWNER_LOGIN_PROBE, '--json', '--slug', 'acme']);
    expect(calls[0].env.TWENTY_OWNER_PASSWORD).toBe(PASSWORD);
  });

  it('names a refused sign-in and an account without the permission', async () => {
    for (const code of ['login_refused', 'no_permission'] as const) {
      const { stack } = fakeStack([JSON.stringify({ error: code, message: 'x' })], 4);
      await expect(checkOwnerLogin(stack, { slug: 'acme', owner })).rejects.toMatchObject({ reason: code });
    }
  });
});

describe('ownerStdinAvailable', () => {
  const files = (crm: string | null) => ({ readText: async () => crm }) as unknown as StackFiles;

  it('is true only for a crm.sh that takes --owner-stdin (stack v0.3.20)', async () => {
    await expect(ownerStdinAvailable(files('      --owner-stdin) owner_stdin=1; shift ;;'))).resolves.toBe(true);
    await expect(ownerStdinAvailable(files('      --slug) slug="$2"; shift 2 ;;'))).resolves.toBe(false);
    await expect(ownerStdinAvailable(files(null))).resolves.toBe(false);
  });
});

describe('stack v0.3.21 json lines', () => {
  const errorLine = (error: string, message = 'x') => JSON.stringify({ phase: 'error', error, step: null, message, logTail: [] });

  it('passes --json on every action and reads each done line', async () => {
    const created = fakeStack([JSON.stringify({ phase: 'done', id: 'k1', token: TOKEN })]);
    await expect(createMemberKey(created.stack, { jsonLines: true, name: 'Ada', access: 'read' })).resolves.toEqual({ id: 'k1', token: TOKEN });
    expect(created.calls[0].args).toEqual(['key', 'create', '--name', 'Ada', '--access', 'read', '--slug', 'main', '--json']);

    const revoked = fakeStack([JSON.stringify({ phase: 'done' })]);
    await revokeMemberKey(revoked.stack, { jsonLines: true, id: 'k1' });
    expect(revoked.calls[0].args).toEqual(['key', 'revoke', '--id', 'k1', '--slug', 'main', '--json']);

    const listed = fakeStack([
      JSON.stringify({ phase: 'done', keys: [{ id: 'k1', name: 'Ada', revoked: false }, { id: 'k2', name: 'Ada', revoked: true }] }),
    ]);
    await expect(listMemberKeys(listed.stack, { jsonLines: true, name: 'Ada' })).resolves.toEqual([{ id: 'k1', name: 'Ada' }]);
    expect(listed.calls[0].args).toEqual(['key', 'list', '--name', 'Ada', '--json', '--slug', 'main']);
  });

  it('keeps --owner-stdin with --json for a hosted workspace', async () => {
    const { stack, calls } = fakeStack([JSON.stringify({ phase: 'done', keys: [] })]);
    await checkOwnerLogin(stack, { slug: 'acme', owner, ownerStdin: true });
    expect(calls[0].args).toEqual(['key', 'list', '--name', OWNER_LOGIN_PROBE, '--json', '--slug', 'acme', '--owner-stdin']);
  });

  it('maps the renamed errors and their exit codes to the same reasons', async () => {
    const cases: [string, number, string][] = [
      ['no_access', 4, 'no_permission'],
      ['server_unreachable', 4, 'unreachable'],
      ['command_failed', 4, 'failed'],
      ['login_refused', 4, 'login_refused'],
      ['not_found', 2, 'not_found'],
      ['bad_input', 2, 'usage'],
      ['bad_slug', 2, 'usage'],
    ];
    for (const [code, exit, reason] of cases) {
      const { stack } = fakeStack([errorLine(code, `Twenty said ${PASSWORD}`)], exit);
      const error = (await revokeMemberKey(stack, { jsonLines: true, id: 'k9' }).catch((e: unknown) => e)) as CrmKeyError;
      expect(error.reason).toBe(reason);
      expect(error.message).not.toContain(PASSWORD);
    }
  });

  it('is detected from crm.sh key_finish', async () => {
    const files = (crm: string | null) => ({ readText: async () => crm }) as unknown as StackFiles;
    await expect(keyJsonLinesAvailable(files('key_finish() {'))).resolves.toBe(true);
    await expect(keyJsonLinesAvailable(files('cmd_key() {'))).resolves.toBe(false);
    await expect(keyJsonLinesAvailable(files(null))).resolves.toBe(false);
  });
});

describe('ownerLoginTransport', () => {
  const files = (crm: string | null) => ({ readText: async () => crm }) as unknown as StackFiles;

  it('sends the login on stdin and asks for json lines on a v0.3.21 tree', async () => {
    await expect(ownerLoginTransport(files('--owner-stdin) owner_stdin=1;;\nkey_finish() {'), true)).resolves.toEqual({
      ownerStdin: true,
      jsonLines: true,
    });
  });

  it('falls back to the environment on an older tree on this Mac', async () => {
    await expect(ownerLoginTransport(files('cmd_key() {'), false)).resolves.toEqual({ ownerStdin: false, jsonLines: false });
  });

  it('refuses an older tree on another computer', async () => {
    await expect(ownerLoginTransport(files('cmd_key() {'), true)).rejects.toThrow(REMOTE_OWNER_LOGIN_TEXT);
  });
});
