import path from 'node:path';
import { readHermesEnv, removeHermesEnvLines, upsertHermesEnvLines } from '../stackEnv';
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

/**
 * Hermes's rule for which folders under `profiles/` are profiles (`hermes_constants.py`
 * `named_profile_is_live`, `PROFILE_ID_RE`, `_PROFILE_IDENTITY_MARKERS`, `_DELETED_PROFILES_DIR` in
 * Hermes v1.0.0). The stack's scripts use the same rule from v0.3.24, so `sessions.sh import`
 * reports a folder that fails it as `profile_missing`. A bind-mount target such as
 * `profiles/<name>/memories` or a failed create leaves a folder that fails it.
 */
const HERMES_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PROFILE_IDENTITY_FILES = ['config.yaml', '.env', 'SOUL.md', 'profile.yaml', 'auth.json', 'state.db'];
const DELETED_PROFILES_REL = `${HERMES_PROFILES_REL}/.deleted`;

/**
 * What `profiles/<name>/` is to Hermes: a profile, a deleted one (`.deleted/<name>` exists), a
 * folder that isn't one, or nothing.
 */
export type HermesProfileFolder = 'profile' | 'deleted' | 'not-a-profile' | 'missing';

export async function readHermesProfileFolder(files: StackFiles, name: string): Promise<HermesProfileFolder> {
  const dirRel = profileDirRel(name);
  const dir = await files.stat('data', dirRel);
  if (!dir) return 'missing';
  if (dir.kind !== 'folder' || name === 'default' || !HERMES_PROFILE_NAME_RE.test(name)) return 'not-a-profile';
  if (await files.exists('data', `${DELETED_PROFILES_REL}/${name}`)) return 'deleted';
  const entries = new Set((await files.list('data', dirRel)) ?? []);
  for (const marker of PROFILE_IDENTITY_FILES) {
    if (!entries.has(marker)) continue;
    // Hermes counts a file or any link, a dangling one too; stat follows links and is null for a
    // dangling one.
    const stat = await files.stat('data', `${dirRel}/${marker}`);
    if (!stat || stat.kind === 'file') return 'profile';
  }
  return 'not-a-profile';
}

/** The named profiles, by Hermes's rule. The default profile isn't listed. */
export async function listHermesProfiles(files: StackFiles): Promise<string[]> {
  const names = (await files.list('data', HERMES_PROFILES_REL)) ?? [];
  const live: string[] = [];
  for (const name of names) {
    if ((await readHermesProfileFolder(files, name)) === 'profile') live.push(name);
  }
  return live;
}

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

/** A profile's `.env` as Hermes reads it; `{}` when it is missing or unreadable. */
export function readHermesProfileEnv(files: StackFiles, profile: string): Promise<Record<string, string>> {
  return readHermesEnv(files, 'data', hermesProfileEnvRel(profile));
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
  const { changed } = await editProfileEnvs(files, profiles, (current) => upsertHermesEnvLines(current, values));
  return { changed };
}

/** Drop the lines that set `names` from each profile's `.env`. Returns whether any file changed. */
export async function removeEnvValuesFromProfiles(
  files: StackFiles,
  profiles: readonly string[],
  names: readonly string[]
): Promise<{ changed: boolean }> {
  if (names.length === 0) return { changed: false };
  const { changed } = await editProfileEnvs(files, profiles, (current) => removeHermesEnvLines(current, names));
  return { changed };
}
