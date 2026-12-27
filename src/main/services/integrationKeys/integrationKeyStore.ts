import { randomBytes } from 'node:crypto';
import Store from 'electron-store';
import type {
  IntegrationKeyBinding,
  IntegrationKeySummary,
  KeyPlacement,
} from '../../../shared/types/integrationKeys';
import { parseKeyHost, validKeyName, validPlacementName } from '../../../shared/integrationKeyHost';
import { APP_NAME } from '../../../shared/buildIdentity';
import { encryptToBase64, tryDecryptFromBase64 } from '../secrets/osEncryption';

/**
 * Integration keys (ADR 0082). Keys are per Mac, keyed by variable name. The key is encrypted
 * with the OS keychain; the placeholder is stored in plain text, since it is written to the
 * worker's `keys.env` anyway and only works through this Mac's bridge.
 */

interface StoredIntegrationKey {
  host: string;
  placement: KeyPlacement;
  /** base64 of the keychain-encrypted key. */
  keyCiphertext: string;
  placeholder: string;
  agent: string | null;
  savedAt: string;
}

interface IntegrationKeyStoreState {
  keys: Record<string, StoredIntegrationKey>;
}

let store: Store<IntegrationKeyStoreState> | null = null;
function getStore(): Store<IntegrationKeyStoreState> {
  store ??= new Store<IntegrationKeyStoreState>({ name: 'integration-keys', defaults: { keys: {} } });
  return store;
}

/**
 * Names whose key didn't decrypt this run (keychain reset, another Mac user). Parking a request
 * is synchronous, so it reads this rather than decrypting; the bridge sync at start-up decrypts
 * every key and fills it.
 */
const unreadable = new Set<string>();

function entries(): Record<string, StoredIntegrationKey> {
  return getStore().get('keys');
}

/** The entry stored under `name`, never a property the object inherits (`toString`, `constructor`). */
function ownEntry(keys: Record<string, StoredIntegrationKey>, name: string): StoredIntegrationKey | undefined {
  return Object.hasOwn(keys, name) ? keys[name] : undefined;
}

function mintPlaceholder(): string {
  return `bdk_${randomBytes(32).toString('base64url')}`;
}

function cleanPlacement(placement: KeyPlacement): KeyPlacement {
  if (placement.kind === 'bearer') return { kind: 'bearer' };
  const name = placement.name.trim();
  if (!validPlacementName(name)) throw new Error('That header or parameter name can’t hold a key.');
  return { kind: placement.kind, name };
}

export async function saveIntegrationKey(input: {
  name: string;
  host: string;
  placement: KeyPlacement;
  key: string;
  agent: string | null;
}): Promise<{ placeholder: string }> {
  if (!validKeyName(input.name)) {
    throw new Error(
      `${APP_NAME} can’t keep a key named ${JSON.stringify(input.name.slice(0, 80))}. Names use capital letters, digits and underscores, up to 64 characters. Skip this and ask the agent to rename the variable.`
    );
  }
  const host = parseKeyHost(input.host);
  if (!host) throw new Error('Enter a site name such as api.example.com.');
  const placement = cleanPlacement(input.placement);
  const key = input.key.trim();
  if (!key) throw new Error('Enter the key.');
  // Keys go into a header or query, where only printable ASCII travels intact.
  if (!/^[\x20-\x7e]+$/.test(key)) throw new Error('The key has characters an API key can’t contain. Paste it again.');
  // A name that already has a placeholder keeps it: the profile `.env` and anything the agent
  // wrote may hold it, and a new key for the same name should work there without a change.
  const placeholder = ownEntry(entries(), input.name)?.placeholder ?? mintPlaceholder();
  const stored: StoredIntegrationKey = {
    host,
    placement,
    keyCiphertext: await encryptToBase64(key),
    placeholder,
    agent: input.agent,
    savedAt: new Date().toISOString(),
  };
  getStore().set('keys', { ...entries(), [input.name]: stored });
  unreadable.delete(input.name);
  return { placeholder };
}

async function decryptKey(name: string, entry: StoredIntegrationKey): Promise<string | null> {
  const key = await tryDecryptFromBase64(entry.keyCiphertext, (reEncrypted) => {
    const current = entries();
    const now = ownEntry(current, name);
    if (now?.keyCiphertext !== entry.keyCiphertext) return;
    getStore().set('keys', { ...current, [name]: { ...now, keyCiphertext: reEncrypted } });
  });
  if (key === null) unreadable.add(name);
  else unreadable.delete(name);
  return key;
}

function toSummary(name: string, entry: StoredIntegrationKey): IntegrationKeySummary {
  return { name, host: entry.host, placement: entry.placement, agent: entry.agent, savedAt: entry.savedAt };
}

/** The saved key's summary and placeholder, or null when there is none or it no longer decrypts. */
export async function savedKeyFor(
  name: string
): Promise<(IntegrationKeySummary & { placeholder: string }) | null> {
  const entry = ownEntry(entries(), name);
  if (!entry) return null;
  if ((await decryptKey(name, entry)) === null) return null;
  return { ...toSummary(name, entry), placeholder: entry.placeholder };
}

/** {@link savedKeyFor} without decrypting: a key known not to decrypt counts as missing. */
export function savedKeySummary(name: string): IntegrationKeySummary | null {
  const entry = ownEntry(entries(), name);
  return entry && !unreadable.has(name) ? toSummary(name, entry) : null;
}

export function listIntegrationKeys(): IntegrationKeySummary[] {
  return Object.entries(entries())
    .map(([name, entry]) => toSummary(name, entry))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function removeIntegrationKey(name: string): boolean {
  const current = entries();
  if (!Object.hasOwn(current, name)) return false;
  const { [name]: _removed, ...rest } = current;
  getStore().set('keys', rest);
  unreadable.delete(name);
  return true;
}

/** Every binding whose key decrypts, for the bridge. */
export async function integrationKeyBindings(): Promise<IntegrationKeyBinding[]> {
  const bindings: IntegrationKeyBinding[] = [];
  for (const [name, entry] of Object.entries(entries())) {
    const key = await decryptKey(name, entry);
    if (key === null) continue;
    bindings.push({ name, host: entry.host, placement: entry.placement, placeholder: entry.placeholder, key });
  }
  return bindings;
}

/** Variable name → placeholder, for `keys.env`. */
export function integrationKeyPlaceholders(): Record<string, string> {
  return Object.fromEntries(Object.entries(entries()).map(([name, entry]) => [name, entry.placeholder]));
}

/** Every placeholder and every key that decrypts, for masking a bug report. */
export async function integrationKeySecretValues(): Promise<string[]> {
  const bindings = await integrationKeyBindings();
  return [...Object.values(integrationKeyPlaceholders()), ...bindings.map((binding) => binding.key)];
}
