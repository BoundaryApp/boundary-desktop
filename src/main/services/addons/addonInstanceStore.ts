import { isRecord } from '../../../shared/utils/isRecord';
import { ADDON_SLUG } from '../../../shared/utils/slug';
import type { StackFiles } from '../stackHost/types';

// An add-on's instance store under the user-content location (`<store>/instances/<slug>.json`),
// as the stack's `addon_store.py` writes it for Twenty and Todo lists.

/** The slugs with an instance file, valid slugs only; empty when the folder can't be read. */
export async function listInstanceSlugs(files: StackFiles, store: string): Promise<string[]> {
  let names: string[] | null;
  try {
    names = await files.list('userContent', `${store}/instances`);
  } catch {
    return [];
  }
  return (names ?? [])
    .filter((n) => n.endsWith('.json'))
    .map((n) => n.slice(0, -5))
    .filter((slug) => ADDON_SLUG.test(slug));
}

/** An instance file's settings, or null when it's missing or isn't a JSON object. */
export async function readInstanceJson(files: StackFiles, store: string, slug: string): Promise<Record<string, unknown> | null> {
  try {
    const v = JSON.parse((await files.readText('userContent', `${store}/instances/${slug}.json`)) ?? 'null') as unknown;
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}
