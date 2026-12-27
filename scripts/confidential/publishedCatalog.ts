/** Reading the published confidential catalog, for the commands beside this file. */
import { parseCatalog } from '../../src/main/services/inference/confidential/catalog';
import { CATALOG_URL, openEnvelope } from '../../src/main/services/inference/confidential/catalogEnvelope';
import type { ConfidentialCatalog } from '../../src/shared/types/confidential';

/** The bytes at `url`, or null when the server says there is no such file. */
export async function download(url: string): Promise<Uint8Array | null> {
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

export function downloadPublished(): Promise<Uint8Array | null> {
  return download(CATALOG_URL);
}

/** The catalog in a published file, or why the app would refuse it. */
export function readPublished(file: Uint8Array, publicKeys: readonly string[]): ConfidentialCatalog | 'bad-signature' | 'invalid' {
  const opened = openEnvelope(file, publicKeys);
  if (opened.ok === false) return opened.status;
  try {
    const parsed = parseCatalog(JSON.parse(opened.body.toString('utf8')));
    return parsed.ok === true ? parsed.catalog : 'invalid';
  } catch {
    return 'invalid';
  }
}
