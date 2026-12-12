import { describe, expect, it, vi } from 'vitest';
import { createHostedOwnerLogins, type OwnerLoginStorage, type StoredOwnerLogin } from '../hostedOwnerLogins';

vi.mock('electron-store', () => ({ default: vi.fn() }));

const OWNER = { email: 'owner@example.com', password: 'owner-password-xyz' };

/** A store in memory with a reversible stand-in for the keychain. */
function storage(overrides: Partial<OwnerLoginStorage> = {}) {
  let stored: Record<string, StoredOwnerLogin> = {};
  const encrypt = (value: string) => Buffer.from(value).toString('base64').split('').reverse().join('');
  const decrypt = (value: string) => Buffer.from(value.split('').reverse().join(''), 'base64').toString();
  const backing: OwnerLoginStorage = {
    read: () => stored,
    write: (next) => {
      stored = next;
    },
    available: async () => true,
    encrypt: async (value) => encrypt(value),
    decrypt: async (value) => decrypt(value),
    ...overrides,
  };
  return { backing, stored: () => stored };
}

describe('hosted owner sign-ins', () => {
  it('keeps a sign-in encrypted and gives it back', async () => {
    const { backing, stored } = storage();
    const logins = createHostedOwnerLogins(backing);
    await logins.save('acme', OWNER);

    expect(JSON.stringify(stored())).not.toContain(OWNER.password);
    expect(JSON.stringify(stored())).not.toContain(OWNER.email);
    expect(logins.has('acme')).toBe(true);
    expect(logins.refused('acme')).toBe(false);
    await expect(logins.get('acme')).resolves.toEqual(OWNER);
    expect(logins.slugs()).toEqual(['acme']);
  });

  it('marks a refused sign-in until a new one is saved', async () => {
    const logins = createHostedOwnerLogins(storage().backing);
    logins.markRefused('acme');
    expect(logins.has('acme')).toBe(false);
    await logins.save('acme', OWNER);
    logins.markRefused('acme');
    expect(logins.refused('acme')).toBe(true);
    await logins.save('acme', { ...OWNER, password: 'new' });
    expect(logins.refused('acme')).toBe(false);
    await expect(logins.get('acme')).resolves.toEqual({ ...OWNER, password: 'new' });
  });

  it('removes one workspace’s sign-in and leaves the others', async () => {
    const logins = createHostedOwnerLogins(storage().backing);
    await logins.save('acme', OWNER);
    await logins.save('beta', OWNER);
    logins.remove('acme');
    expect(logins.slugs()).toEqual(['beta']);
    await expect(logins.get('acme')).resolves.toBeNull();
  });

  it('gives nothing back when the keychain won’t open it, and keeps nothing without a keychain', async () => {
    const { backing } = storage({ decrypt: async () => null });
    const logins = createHostedOwnerLogins(backing);
    await logins.save('acme', OWNER);
    await expect(logins.get('acme')).resolves.toBeNull();

    const none = createHostedOwnerLogins(storage({ available: async () => false }).backing);
    await expect(none.save('acme', OWNER)).rejects.toThrow('keychain');
    expect(none.has('acme')).toBe(false);
  });

  it('stores a value the keychain re-encrypts in place', async () => {
    const { backing, stored } = storage();
    const logins = createHostedOwnerLogins({
      ...backing,
      decrypt: async (value, onReEncrypted) => {
        onReEncrypted(`${value}=`);
        return backing.decrypt(value, () => undefined);
      },
    });
    await logins.save('acme', OWNER);
    const before = stored().acme.login;
    await logins.get('acme');
    expect(stored().acme.login).toBe(`${before}=`);
  });
});
