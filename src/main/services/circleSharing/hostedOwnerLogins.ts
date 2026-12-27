/**
 * Hosted Twenty workspace owners' sign-ins, kept so Boundary can mint and revoke a key for each
 * member it shares the workspace with (ADR 0072 §3, CR 0025 R3). One per workspace slug,
 * encrypted with the OS keychain. A sign-in is read only to pass to `crm.sh key --slug` and is
 * never sent to the renderer. It is removed when the workspace is disconnected or no longer
 * shared in any Circle.
 */
import Store from 'electron-store';
import { encryptToBase64, isOsEncryptionAvailable, tryDecryptFromBase64 } from '../../host/storage';
import type { OwnerLogin } from '../addons/crmKeys';
import { APP_NAME } from '../../../shared/buildIdentity';

/** What is kept per slug. */
export interface StoredOwnerLogin {
  /** The JSON `{email, password}`, encrypted, as base64. */
  login: string;
  /** Twenty refused it after it was saved; the provider must sign in again. */
  refused?: boolean;
}

export interface OwnerLoginStorage {
  read(): Record<string, StoredOwnerLogin>;
  write(logins: Record<string, StoredOwnerLogin>): void;
  available(): Promise<boolean>;
  encrypt(value: string): Promise<string>;
  decrypt(value: string, onReEncrypted: (next: string) => void): Promise<string | null>;
}

export interface HostedOwnerLogins {
  /** Whether a sign-in is kept for `slug`, without opening it. */
  has(slug: string): boolean;
  /** Whether Twenty refused the kept sign-in since it was saved. */
  refused(slug: string): boolean;
  /** The kept sign-in, or null when there is none or the keychain won't open it. */
  get(slug: string): Promise<OwnerLogin | null>;
  /** Keeps a sign-in Twenty accepted. Throws when the keychain can't keep it. */
  save(slug: string, login: OwnerLogin): Promise<void>;
  markRefused(slug: string): void;
  remove(slug: string): void;
  slugs(): string[];
}

export function createHostedOwnerLogins(storage: OwnerLoginStorage): HostedOwnerLogins {
  const update = (edit: (logins: Record<string, StoredOwnerLogin>) => Record<string, StoredOwnerLogin>) =>
    storage.write(edit({ ...storage.read() }));

  return {
    has: (slug) => Object.hasOwn(storage.read(), slug),
    refused: (slug) => storage.read()[slug]?.refused === true,
    get: async (slug) => {
      const stored = storage.read()[slug];
      if (!stored) return null;
      const json = await storage.decrypt(stored.login, (next) =>
        update((logins) => (logins[slug]?.login === stored.login ? { ...logins, [slug]: { ...logins[slug], login: next } } : logins))
      );
      if (!json) return null;
      try {
        const value = JSON.parse(json) as Partial<OwnerLogin>;
        return typeof value.email === 'string' && typeof value.password === 'string' ? { email: value.email, password: value.password } : null;
      } catch {
        return null;
      }
    },
    save: async (slug, login) => {
      if (!(await storage.available())) throw new Error(`The keychain isn’t available, so ${APP_NAME} can’t keep the owner’s sign-in.`);
      const encrypted = await storage.encrypt(JSON.stringify({ email: login.email, password: login.password }));
      update((logins) => ({ ...logins, [slug]: { login: encrypted } }));
    },
    markRefused: (slug) =>
      update((logins) => (logins[slug] ? { ...logins, [slug]: { ...logins[slug], refused: true } } : logins)),
    remove: (slug) =>
      update((logins) => {
        const { [slug]: _gone, ...rest } = logins;
        return rest;
      }),
    slugs: () => Object.keys(storage.read()),
  };
}

let shared: HostedOwnerLogins | null = null;

/** The app's sign-ins, in the `hosted-owner-logins` store. */
export function hostedOwnerLogins(): HostedOwnerLogins {
  if (!shared) {
    const store = new Store<{ logins: Record<string, StoredOwnerLogin> }>({ name: 'hosted-owner-logins', defaults: { logins: {} } });
    shared = createHostedOwnerLogins({
      read: () => store.get('logins'),
      write: (logins) => store.set('logins', logins),
      available: isOsEncryptionAvailable,
      encrypt: encryptToBase64,
      decrypt: tryDecryptFromBase64,
    });
  }
  return shared;
}
