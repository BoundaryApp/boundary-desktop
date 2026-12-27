import path from 'node:path';
import type { StackFiles } from '../stackHost/types';
import { parseHermesEnv } from './stackEnv';
import { HERMES_HOME_REL, HERMES_PROFILES_REL, hermesProfileEnvRel } from './hermes/hermesProfilePaths';

export const WEB_SEARCH_MODE_ENV = 'HERMES_WEB_SEARCH_MODE';

/**
 * Hermes `.env` files that set HERMES_WEB_SEARCH_MODE: `.env` in the Hermes home and in each
 * `profiles/<name>/`. Hermes loads them with override (hermes_cli/env_loader.py), so a line
 * there wins over the value Boundary passes to the container. Paths are relative to the Hermes
 * home (`hermes/` in the stack's data). Only the key is checked; values aren't returned.
 */
export async function findWebSearchModeOverrides(files: StackFiles): Promise<string[]> {
  const candidates = [hermesProfileEnvRel('')];
  try {
    for (const name of (await files.list('data', HERMES_PROFILES_REL)) ?? []) {
      candidates.push(hermesProfileEnvRel(name));
    }
  } catch {
    /* no profiles folder */
  }
  const found: string[] = [];
  for (const rel of candidates) {
    let contents: string | null;
    try {
      contents = await files.readText('data', rel);
    } catch {
      continue;
    }
    if (contents !== null && Object.hasOwn(parseHermesEnv(contents), WEB_SEARCH_MODE_ENV)) found.push(path.posix.relative(HERMES_HOME_REL, rel));
  }
  return found.sort();
}
