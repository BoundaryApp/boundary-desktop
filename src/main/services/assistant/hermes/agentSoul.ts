import path from 'node:path';
import { BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import type { StackFiles } from '../../stackHost/types';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { profileRel } from './hermesProfilePaths';
import { LEGACY_SOUL_TAILS } from './legacySoulTails';
import { errorText } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';

const SOUL_EXCERPT_MAX = 280;

/**
 * Where an agent's SOUL.md is, relative to the stack's `data` folder. The built-in agent is
 * Hermes's default profile, whose home is `data/hermes` itself (HERMES_HOME=/opt/data).
 */
export function soulFileRel(slug: string): string {
  return profileRel(slug === BUILTIN_ASSISTANT_SLUG ? '' : slug, 'SOUL.md');
}

/** The SOUL.md on this machine, for showing it in the file manager. */
export function resolveSoulFilePath(dataRoot: string, slug: string): string {
  return path.join(dataRoot, ...soulFileRel(slug).split('/'));
}

export function excerptSoul(soul: string, max = SOUL_EXCERPT_MAX): string {
  const lines = soul.replace(/\r\n/g, '\n').split('\n');
  const body: string[] = [];
  let skippedTitle = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!skippedTitle && /^#\s+/.test(trimmed)) {
      skippedTitle = true;
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      if (body.length) break;
      continue;
    }
    if (!trimmed) {
      if (body.length) break;
      continue;
    }
    body.push(trimmed);
  }
  const text = body.join(' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  const clipped = text.slice(0, max).replace(/\s+\S*$/, '').trim();
  return `${clipped || text.slice(0, max).trim()}…`;
}

/** The agent's SOUL.md, or null when it is missing or can't be read. */
export async function readSoulFile(files: StackFiles, slug: string): Promise<string | null> {
  try {
    return await files.readText('data', soulFileRel(slug));
  } catch {
    return null;
  }
}

/**
 * A soul with a new name and role (ADR 0010 §4), or null when it isn't the one Boundary
 * wrote: its first line must still be `# Name` and the old role must still be lines of their
 * own. Only those two parts change, so anything else in the file stays.
 */
export function rewriteSoulIdentity(
  soul: string,
  from: { displayName: string; role: string },
  to: { displayName: string; role: string }
): string | null {
  const text = soul.replace(/\r\n/g, '\n');
  const firstLine = text.split('\n', 1)[0] ?? '';
  const role = from.role.trim();
  if (firstLine.trim() !== `# ${from.displayName.trim()}` || !role) return null;
  const body = `${text.slice(firstLine.length)}\n`;
  const at = body.indexOf(`\n${role}\n`);
  if (at < 0) return null;
  const rest = body.slice(at + 1 + role.length, -1);
  return `# ${to.displayName.trim()}${body.slice(0, at + 1)}${to.role.trim()}${rest}`;
}

const DEFAULT_ROLE = 'Focus on your specialty; collaborate via project files and shared rooms.';

/**
 * A new agent's soul when nobody supplied one: its name as the heading, then its role
 * (ADR 0075 §3). The app's rules come from the boundary-app skill, not the soul.
 */
export function soulForRole(displayName: string, role: string): string {
  return `# ${displayName.trim()}\n\n${role.trim() || DEFAULT_ROLE}\n`;
}

/**
 * The soul without the sections an older Boundary put after the role, or null when it doesn't
 * end with one of those shapes word for word (ADR 0075 §8). Line endings and trailing
 * whitespace don't count; what comes before the sections stays as it is.
 */
export function stripLegacyAppSections(soul: string, appName: string = APP_NAME): string | null {
  const text = soul.replace(/\r\n/g, '\n').trimEnd();
  for (const tail of LEGACY_SOUL_TAILS) {
    const old = tail(appName).trimEnd();
    if (!text.endsWith(old)) continue;
    const before = text.slice(0, text.length - old.length);
    if (before && !before.endsWith('\n')) continue;
    const kept = before.trimEnd();
    if (kept) return `${kept}\n`;
  }
  return null;
}

/** A loose sign that a soul still holds the app's old rules, for the soul sheet's note. */
export function hasLegacyAppSections(soul: string): boolean {
  return soul.includes('## Memory') && soul.includes('Room posts without @');
}

/**
 * Remove the app's old sections from the souls of agents Boundary created. Once removed nothing
 * matches again, so this needs no record that it ran. The built-in agent's soul never had them.
 * Returns the slugs whose soul changed.
 */
export async function migrateAgentSouls(
  files: StackFiles,
  slugs: readonly string[],
  appName: string = APP_NAME
): Promise<string[]> {
  const changed: string[] = [];
  for (const slug of slugs) {
    if (slug === BUILTIN_ASSISTANT_SLUG || slug === '') continue;
    const soul = await readSoulFile(files, slug);
    if (soul === null) continue;
    const stripped = stripLegacyAppSections(soul, appName);
    if (stripped === null) continue;
    try {
      await files.writeText('data', soulFileRel(slug), stripped);
      console.log(`[agentSoul] removed app sections ${slug}`);
      persistDebugLog('agent-soul', 'app sections removed', { slug });
      changed.push(slug);
    } catch (err) {
      console.warn(`[agentSoul] app sections not removed ${slug}`, errorText(err));
      persistDebugLog('agent-soul', 'app sections not removed', { slug, error: errorText(err) });
    }
  }
  return changed;
}
