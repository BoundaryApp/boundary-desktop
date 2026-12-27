import { describe, expect, it } from 'vitest';
import type { StackCommands } from '../../stackHost/types';
import type { StackScripts } from '../addonInstances';
import type { ShareableAddon } from '../addonShare';
import { checkMemberOwnerLogin, createMemberKey, listMemberKeys, MemberKeyError, portableKeyName, revokeMemberKey } from '../memberKeys';

type Call = { script: string; args: string[]; input?: string };

function fakeStack(stdout: string[], code = 0): { stack: StackScripts; calls: Call[] } {
  const calls: Call[] = [];
  const runScript: StackCommands['runScript'] = async (script, args, options) => {
    calls.push({ script, args, input: options.input });
    for (const line of stdout) options.onStdout?.(line);
    return code;
  };
  return { stack: { runScript, env: { PATH: '/usr/bin' } }, calls };
}

/** Vikunja as stack v0.3.21's `list --json` describes it. */
const VIKUNJA: ShareableAddon = {
  id: 'vikunja',
  entryName: 'todos-{slug}',
  levels: ['read', 'write'],
  forward: { methods: ['POST'], path: '', query: [], headers: { request: [], response: [] } },
  handout: true,
  keys: 'member',
  memberKeys: {
    create: ['scripts/todo.sh', 'key', 'create', '--json'],
    revoke: ['scripts/todo.sh', 'key', 'revoke', '--json'],
    list: ['scripts/todo.sh', 'key', 'list', '--json'],
  },
  listens: false,
};

const TOKEN = 'tk_member-token-abc';
const PASSWORD = 'owner-password-xyz';
const owner = { email: 'owner', password: PASSWORD };
const done = (fields: Record<string, unknown>) => JSON.stringify({ phase: 'done', ...fields });

describe('createMemberKey (any add-on with share.memberKeys)', () => {
  it('runs the manifest’s create command on the stack’s own server and returns the key from the done line', async () => {
    const { stack, calls } = fakeStack([done({ id: '7', token: TOKEN })]);
    await expect(createMemberKey(stack, VIKUNJA, { slug: 'main', name: 'Ada · Team', access: 'write' })).resolves.toEqual({ id: '7', token: TOKEN });
    expect(calls[0].script).toBe('scripts/todo.sh');
    expect(calls[0].args).toEqual(['key', 'create', '--json', '--name', 'Ada.Team', '--access', 'write', '--slug', 'main']);
    expect(calls[0].input).toBe('');
  });

  it('sends a remote owner’s sign-in on stdin with --owner-stdin, under the add-on’s field names', async () => {
    const { stack, calls } = fakeStack([done({ id: '7', token: TOKEN })]);
    await createMemberKey(stack, VIKUNJA, { slug: 'work', owner, ownerField: 'username', name: 'Ada', access: 'read' });
    expect(calls[0].args).toEqual(['key', 'create', '--json', '--name', 'Ada', '--access', 'read', '--slug', 'work', '--owner-stdin']);
    expect(JSON.parse(calls[0].input ?? '')).toEqual({ username: 'owner', password: PASSWORD });
    expect(calls[0].args.join(' ')).not.toContain(PASSWORD);
  });

  it('names the stack’s error without repeating its message', async () => {
    const { stack } = fakeStack([JSON.stringify({ phase: 'error', error: 'login_refused', message: `refused ${PASSWORD}` })], 4);
    const error = await createMemberKey(stack, VIKUNJA, { slug: 'work', owner, ownerField: 'username', name: 'Ada', access: 'read' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MemberKeyError);
    expect(error).toMatchObject({ reason: 'login_refused' });
    expect(String((error as Error).message)).not.toContain(PASSWORD);
  });

  it('tells an unverified certificate apart from a server that doesn’t answer', async () => {
    const message = "can't verify the certificate of Vikunja at https://todos.example.com: self-signed certificate";
    const { stack } = fakeStack([JSON.stringify({ phase: 'error', error: 'certificate_untrusted', message })], 4);
    const error = await createMemberKey(stack, VIKUNJA, { slug: 'work', owner, ownerField: 'username', name: 'Ada', access: 'read' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'certificate_untrusted' });
    expect(String((error as Error).message)).toContain('HTTPS certificate');
  });

  it('is unexpected without a token, and refuses a command outside the stack’s scripts', async () => {
    const { stack } = fakeStack([done({ id: '7' })]);
    await expect(createMemberKey(stack, VIKUNJA, { slug: 'main', name: 'Ada', access: 'read' })).rejects.toMatchObject({ reason: 'unexpected' });
    const odd = { ...VIKUNJA, memberKeys: { ...VIKUNJA.memberKeys!, create: ['/bin/sh', '-c', 'x'] } };
    const { stack: other, calls } = fakeStack([]);
    await expect(createMemberKey(other, odd, { slug: 'main', name: 'Ada', access: 'read' })).rejects.toMatchObject({ reason: 'unexpected' });
    expect(calls).toHaveLength(0);
  });

  it('refuses an add-on without member keys', async () => {
    const { stack } = fakeStack([]);
    await expect(createMemberKey(stack, { ...VIKUNJA, memberKeys: null }, { slug: 'main', name: 'Ada', access: 'read' })).rejects.toMatchObject({
      reason: 'unexpected',
    });
  });
});

describe('revokeMemberKey and listMemberKeys', () => {
  it('revokes by id, and a key the add-on doesn’t know is not_found', async () => {
    const { stack, calls } = fakeStack([done({})]);
    await revokeMemberKey(stack, VIKUNJA, { slug: 'main', id: '7' });
    expect(calls[0].args).toEqual(['key', 'revoke', '--json', '--id', '7', '--slug', 'main']);
    const gone = fakeStack([JSON.stringify({ phase: 'error', error: 'not_found', message: 'no token 7' })], 2);
    await expect(revokeMemberKey(gone.stack, VIKUNJA, { slug: 'main', id: '7' })).rejects.toMatchObject({ reason: 'not_found' });
  });

  it('lists the keys named for one member from the done line', async () => {
    const { stack, calls } = fakeStack([done({ keys: [{ id: '7', name: 'member:Ada:ro' }, { id: 'x' }] })]);
    await expect(listMemberKeys(stack, VIKUNJA, { slug: 'main', name: 'Ada' })).resolves.toEqual([{ id: '7', name: 'member:Ada:ro' }]);
    expect(calls[0].args).toEqual(['key', 'list', '--json', '--name', 'Ada', '--slug', 'main']);
  });

  it('checks an owner’s sign-in with list, making nothing', async () => {
    const { stack, calls } = fakeStack([done({ keys: [] })]);
    await checkMemberOwnerLogin(stack, VIKUNJA, { slug: 'work', owner, ownerField: 'username' });
    expect(calls[0].args.slice(0, 3)).toEqual(['key', 'list', '--json']);
    expect(calls[0].args).toContain('--owner-stdin');
  });
});

describe('portableKeyName', () => {
  it('keeps letters, digits, dot, underscore and hyphen, at most 64 of them', () => {
    expect(portableKeyName('Ada Lovelace · Book club')).toBe('Ada-Lovelace.Book-club');
    expect(portableKeyName('Zoë ✨ · Team')).toBe('Zo.Team');
    expect(portableKeyName('✨')).toBe('member');
    expect(portableKeyName('a'.repeat(100))).toHaveLength(64);
  });
});
