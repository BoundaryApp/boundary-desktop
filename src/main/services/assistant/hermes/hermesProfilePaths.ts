import path from 'node:path';
import { removeEnvLines, upsertEnvLines } from '../stackEnv';
import type { StackFiles } from '../../stackHost/types';

/**
 * Where Hermes keeps a profile's files, relative to the stack's `data` location. Hermes's home is
 * `data/hermes` (HERMES_HOME=/opt/data in the container); the default profile lives in the home
 * itself and every named profile in `profiles/<name>/` under it (hermes_cli/profiles.py
 * `get_profile_dir`). `''` is the default profile.
 */
export const HERMES_HOME_REL = 'hermes';

/** The folder that holds the named profiles, one sub-folder each. */
export const HERMES_PROFILES_REL = `${HERMES_HOME_REL}/profiles`;

/** A profile's home folder. `''` is the default profile. */
export function profileDirRel(profile: string): string {
  return profile === '' ? HERMES_HOME_REL : `${HERMES_PROFILES_REL}/${profile}`;
}

/** `file` inside a profile's home, e.g. `profileRel('coder', 'SOUL.md')`. `''` is the default profile. */
export function profileRel(profile: string, file: string): string {
  return `${profileDirRel(profile)}/${file}`;
}

/** A profile's `.env`, which Hermes loads as that profile's secrets. */
export function hermesProfileEnvRel(profile: string): string {
  return profileRel(profile, '.env');
}

/** A profile's `config.yaml`. */
export function hermesProfileConfigRel(profile: string): string {
  return profileRel(profile, 'config.yaml');
}

/** Host path of a profile-relative path under the stack data root on this machine. */
export function hermesDataPath(dataRoot: string, rel: string): string {
  return path.join(dataRoot, ...rel.split('/'));
}

/** Apply `edit` to each existing profile's `.env`. Returns the profiles it read and whether a file changed. */
export async function editProfileEnvs(
  files: StackFiles,
  profiles: readonly string[],
  edit: (current: string) => string
): Promise<{ written: string[]; changed: boolean }> {
  const written: string[] = [];
  let changed = false;
  for (const profile of profiles) {
    const envRel = hermesProfileEnvRel(profile);
    if (!(await files.exists('data', path.posix.dirname(envRel)))) continue;
    const current = (await files.readText('data', envRel)) ?? '';
    const next = edit(current);
    if (next !== current) {
      await files.writeText('data', envRel, next, { mode: 0o600 });
      changed = true;
    }
    written.push(profile);
  }
  return { written, changed };
}

/**
 * Write `values` into each profile's `.env`. Profiles whose folder doesn't exist yet are skipped
 * (Hermes creates them at bootstrap). Returns whether any file changed; nothing with values is
 * logged.
 */
export async function writeEnvValuesToProfiles(
  files: StackFiles,
  profiles: readonly string[],
  values: Record<string, string>
): Promise<{ changed: boolean }> {
  if (Object.keys(values).length === 0) return { changed: false };
  const { changed } = await editProfileEnvs(files, profiles, (current) => upsertEnvLines(current, values));
  return { changed };
}

/** Drop the lines that set `names` from each profile's `.env`. Returns whether any file changed. */
export async function removeEnvValuesFromProfiles(
  files: StackFiles,
  profiles: readonly string[],
  names: readonly string[]
): Promise<{ changed: boolean }> {
  if (names.length === 0) return { changed: false };
  const { changed } = await editProfileEnvs(files, profiles, (current) => removeEnvLines(current, names));
  return { changed };
}
