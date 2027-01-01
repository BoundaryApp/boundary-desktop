/**
 * The pure parts of reviewing, signing and publishing the confidential provider catalog
 * (ADR 0047 decision 4). The commands beside this file do the reading, asking and uploading.
 */
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { parseCatalog } from '../../src/main/services/inference/confidential/catalog';
import { LIVE_ADAPTER_IDS } from '../../src/main/services/inference/confidential/liveProviders';
import { hardwareSettingsOf, hardwareSha256Of } from '../../src/main/services/inference/confidential/privatemode/privatemodeAttestation';
import type { CatalogProvider, ConfidentialCatalog } from '../../src/shared/types/confidential';
import { isRecord } from '../../src/shared/utils/isRecord';

/** One value that differs; `undefined` for a value only one side has. */
interface Change {
  path: string;
  from: unknown;
  to: unknown;
}

function segment(key: string): string {
  return /^[\w-]+$/.test(key) ? key : JSON.stringify(key);
}

/** Every leaf that differs between two JSON values. Lists compare by position. */
export function changesBetween(from: unknown, to: unknown, path: string[] = []): Change[] {
  const lists = Array.isArray(from) && Array.isArray(to);
  if (lists || (isRecord(from) && isRecord(to))) {
    const [a, b] = [from as Record<string, unknown>, to as Record<string, unknown>];
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) => changesBetween(a[key], b[key], [...path, segment(key)]));
  }
  return JSON.stringify(from) === JSON.stringify(to) ? [] : [{ path: path.join('.'), from, to }];
}

export function changeLine({ path, from, to }: Change): string {
  return `${path}: ${JSON.stringify(from) ?? '(none)'} -> ${JSON.stringify(to) ?? '(none)'}`;
}

/** Models and providers keyed by id, so an added entry doesn't shift the rest. */
function byId(catalog: { models: unknown[]; providers: unknown[] }): Record<string, unknown> {
  const keyed = (entries: unknown[]): Record<string, unknown> =>
    Object.fromEntries(entries.map((entry, index) => [isRecord(entry) && typeof entry.id === 'string' ? entry.id : `#${index}`, entry]));
  return { models: keyed(catalog.models), providers: keyed(catalog.providers) };
}

/** What differs between two catalogs, apart from their dates. */
export function catalogChanges(previous: ConfidentialCatalog, next: ConfidentialCatalog): Change[] {
  return changesBetween(byId(previous), byId(next));
}

export function sameContent(a: ConfidentialCatalog, b: ConfidentialCatalog): boolean {
  return catalogChanges(a, b).length === 0;
}

/** The providers `next` no longer has. Publishing it withdraws them from every app. */
export function withdrawn(previous: ConfidentialCatalog, next: ConfidentialCatalog): string[] {
  return previous.providers.map((provider) => provider.id).filter((id) => !next.providers.some((provider) => provider.id === id));
}

/**
 * The bytes to sign: the bundled catalog dated `publishedAt`, without the scripted stand-ins and
 * the models only they use. Throws when the app would drop or not read any part of it.
 */
export function publishedBody(source: unknown, publishedAt: string): Buffer {
  const parsed = parseCatalog(source);
  if (parsed.ok === false) throw new Error(`The catalog can’t be read: ${parsed.error}.`);
  if (parsed.dropped.length > 0) {
    const reasons = parsed.dropped.map((drop) => `${drop.providerId}${drop.modelId ? `/${drop.modelId}` : ''}: ${drop.reason}`);
    throw new Error(`The app would drop part of the catalog.\n${reasons.join('\n')}`);
  }
  const { catalog } = parsed;
  const unread = changesBetween(byId(source as { models: unknown[]; providers: unknown[] }), byId(catalog));
  if (unread.length > 0) throw new Error(`The app doesn’t read these catalog values:\n${unread.map(changeLine).join('\n')}`);
  const providers = catalog.providers.filter((provider) => LIVE_ADAPTER_IDS.has(provider.id));
  const used = (list: CatalogProvider[]): Set<string> => new Set(list.flatMap((provider) => Object.keys(provider.offers)));
  const [all, real] = [used(catalog.providers), used(providers)];
  const models = catalog.models.filter((model) => real.has(model.id) || !all.has(model.id));
  return Buffer.from(JSON.stringify({ ...catalog, publishedAt, models, providers }));
}

/** A private key from PEM, or from the one-line base64 (PKCS #8) `makeKeys` keeps. As PEM. */
export function privateKeyPem(text: string): string {
  let key: KeyObject;
  try {
    key = text.includes('-----BEGIN')
      ? createPrivateKey(text)
      : createPrivateKey({ key: Buffer.from(text.trim(), 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    throw new Error('That isn’t an Ed25519 private key.');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('That isn’t an Ed25519 private key.');
  return key.export({ type: 'pkcs8', format: 'pem' }).toString();
}

/** The public key (SPKI PEM) of a private key. */
export function publicKeyOf(privatePem: string): string {
  return createPublicKey(privatePem).export({ type: 'spki', format: 'pem' }).toString();
}

/** The published file's text: `body` and its signature (`catalogEnvelope.ts`). */
export function sealEnvelope(body: Buffer, privatePem: string): string {
  const signature = sign(null, body, createPrivateKey(privatePem));
  return JSON.stringify({ body: body.toString('base64'), signature: signature.toString('base64') });
}

/** The manifest's workloads, each `WorkloadSecretID` without its namespace, which changes by release. */
function workloads(manifest: unknown): string[] {
  const policies = isRecord(manifest) && isRecord(manifest.Policies) ? Object.values(manifest.Policies) : [];
  return policies.flatMap((policy) => {
    if (!isRecord(policy) || typeof policy.WorkloadSecretID !== 'string') return ['(no WorkloadSecretID)'];
    const parts = policy.WorkloadSecretID.split('/');
    return [parts.filter((_, index) => index !== parts.length - 2).join('/')];
  });
}

/** What a reviewer has to judge between two Privatemode manifests. */
export function compareManifests(previous: unknown, next: unknown): { hardware: Change[]; workloadsAdded: string[]; workloadsRemoved: string[] } {
  const [before, after] = [hardwareSettingsOf(previous), hardwareSettingsOf(next)];
  if (!before || !after) throw new Error('A manifest’s hardware settings can’t be read.');
  const [old, current] = [workloads(previous), workloads(next)];
  return {
    hardware: changesBetween(before, after),
    workloadsAdded: current.filter((id) => !old.includes(id)),
    workloadsRemoved: old.filter((id) => !current.includes(id)),
  };
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** How the app would treat this manifest under the provider's pins (`attestPrivatemode`). */
export function pinStatus(manifest: Uint8Array, provider: CatalogProvider): 'reviewed' | 'level B' | 'refused' {
  if (provider.manifestSha256?.includes(sha256(manifest))) return 'reviewed';
  let hardware: string | null = null;
  try {
    hardware = hardwareSha256Of(JSON.parse(new TextDecoder().decode(manifest)));
  } catch {
    // Not JSON: no hardware settings to match.
  }
  return hardware !== null && provider.hardwareSha256?.includes(hardware) ? 'level B' : 'refused';
}
