import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

type JsonObject = Record<string, unknown>;

/**
 * Chrome preferences Boundary sets on its own profile before each launch. Logins the agent makes
 * are kept in the vault (`browser_vault create_login`), so Chrome's password manager would only
 * keep a second copy in the profile, and its "Save password?" bubble covers the page the agent
 * reads. Autofill is off for the same reason: the agent fills forms from what it was given.
 */
export const BOUNDARY_PROFILE_PREFS: JsonObject = {
  credentials_enable_service: false,
  profile: { password_manager_enabled: false },
  autofill: { profile_enabled: false, credit_card_enabled: false },
};

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `existing` with `wanted`'s values set, keeping every other key Chrome wrote. */
export function mergePrefs(existing: JsonObject, wanted: JsonObject): JsonObject {
  const merged: JsonObject = { ...existing };
  for (const [key, value] of Object.entries(wanted)) {
    merged[key] = isObject(value) && isObject(existing[key]) ? mergePrefs(existing[key], value) : value;
  }
  return merged;
}

/**
 * Writes `BOUNDARY_PROFILE_PREFS` into the profile's `Default/Preferences`. Chrome rewrites that
 * file while it runs, so this runs before each launch and merges rather than replacing. A file
 * that isn't a JSON object is left alone, since replacing it would drop the person's settings.
 */
export function applyProfilePrefs(profileDir: string): 'written' | 'unchanged' | 'unreadable' {
  const dir = path.join(profileDir, 'Default');
  const file = path.join(dir, 'Preferences');
  let existing: JsonObject = {};
  let raw: string | null = null;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return 'unreadable';
  }
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isObject(parsed)) return 'unreadable';
      existing = parsed;
    } catch {
      return 'unreadable';
    }
  }
  const merged = mergePrefs(existing, BOUNDARY_PROFILE_PREFS);
  const next = JSON.stringify(merged);
  if (raw !== null && next === JSON.stringify(existing)) return 'unchanged';
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.boundary-tmp`;
  writeFileSync(tmp, next);
  renameSync(tmp, file);
  return 'written';
}
