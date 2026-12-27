/** What `privatemode-watch.ts` decides, apart from its network and output. */
import { pinStatus } from './catalogPublishing';
import { readPublished } from './publishedCatalog';

const FAILURES = {
  'level B': 'Privatemode: level B, release not reviewed',
  refused: 'Privatemode: refused, hardware settings not reviewed',
} as const;

/** How apps on the published catalog treat the manifest Privatemode serves. */
export function watchResult(manifest: Uint8Array, envelope: Uint8Array, keys: readonly string[]): { ok: boolean; title: string } {
  const catalog = readPublished(envelope, keys);
  if (typeof catalog === 'string') return { ok: false, title: 'Published catalog failed its signature check' };
  const provider = catalog.providers.find((candidate) => candidate.id === 'privatemode');
  if (!provider) return { ok: true, title: 'Privatemode is withdrawn from the published catalog' };
  const status = pinStatus(manifest, provider);
  return status === 'reviewed' ? { ok: true, title: 'Privatemode reviewed' } : { ok: false, title: FAILURES[status] };
}

/**
 * A failed run's reason as a GitHub annotation. It goes in the message, because GitHub drops an
 * annotation without one and ends a title at a comma.
 */
export function errorLine(reason: string): string {
  return `::error title=Privatemode watch::${reason}`;
}

/** The first of three attempts that returns a file, or null when none does. */
export async function threeTries(
  attempt: () => Promise<Uint8Array | null>,
  wait: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 5_000))
): Promise<Uint8Array | null> {
  for (let tried = 0; tried < 3; tried += 1) {
    if (tried > 0) await wait();
    const file = await attempt().catch((): null => null);
    if (file !== null) return file;
  }
  return null;
}
