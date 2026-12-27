import fs from 'node:fs';
import path from 'node:path';
import type { ChatHistoryImportCount } from '../../../../shared/types/chatHistory';
import { isRecord } from '../../../../shared/utils/isRecord';
import { BOUNDARY_HISTORY_FILE, BOUNDARY_HISTORY_FORMAT, type BoundaryHistoryFile } from './boundaryHistory';
import type { SessionsImportOutcome, SessionsImportProfileLine } from './sessionsImport';

// Import history… (ADR 0070 §5, §7, §10): checks the folder is a stack export, then the stack
// imports it. Boundary reads `manifest.json` and its own `boundary.json`, never the `.jsonl` files.

const SESSIONS_MANIFEST_FILE = 'manifest.json';
const SESSIONS_MANIFEST_FORMAT = 'assistant-sessions/1';

export interface ManifestProfile {
  name: string;
  sessions: number;
}

export type ManifestCheck = { kind: 'ok'; profiles: ManifestProfile[] } | { kind: 'refused'; error: string };

const NOT_AN_EXPORT = 'That folder isn’t a chat history export. Choose the folder Export history made, the one holding manifest.json.';

/** Reads `<folder>/manifest.json` and checks it is a `sessions.sh export` manifest. */
export async function checkExportFolder(folder: string): Promise<ManifestCheck> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(folder, SESSIONS_MANIFEST_FILE), 'utf8');
  } catch {
    return { kind: 'refused', error: NOT_AN_EXPORT };
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch {
    return { kind: 'refused', error: NOT_AN_EXPORT };
  }
  if (!isRecord(manifest) || manifest.format !== SESSIONS_MANIFEST_FORMAT || !Array.isArray(manifest.profiles)) {
    return { kind: 'refused', error: NOT_AN_EXPORT };
  }
  const profiles = manifest.profiles
    .filter((p): p is Record<string, unknown> => isRecord(p) && typeof p.name === 'string' && p.name.length > 0)
    .map((p) => ({ name: p.name as string, sessions: typeof p.sessions === 'number' && p.sessions >= 0 ? Math.floor(p.sessions) : 0 }));
  return { kind: 'ok', profiles };
}

export type BoundaryFileRead =
  | { kind: 'ok'; history: BoundaryHistoryFile }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

const isArray = (value: unknown): value is unknown[] => Array.isArray(value);

/**
 * Reads `<folder>/boundary.json` (`boundary-history/1`). A folder `sessions.sh` made directly has
 * none, and still imports (ADR 0070 §5). A file in another format, or whose lists aren't lists,
 * is unreadable and left out the same way.
 */
export async function readBoundaryHistoryFile(folder: string): Promise<BoundaryFileRead> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(folder, BOUNDARY_HISTORY_FILE), 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable' };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { kind: 'unreadable' };
  }
  if (!isRecord(data) || data.format !== BOUNDARY_HISTORY_FORMAT) return { kind: 'unreadable' };
  const lists = [data.agents, data.channels, data.projects, data.writingVoices];
  const maps = [data.sessions, data.standingDmByAgent, data.channelPosts];
  if (!lists.every(isArray) || !maps.every(isRecord)) return { kind: 'unreadable' };
  // Per-scope agent threads came later: a file without them is read as having none.
  const projectThreads = data.projectThreadsByAgent;
  if (projectThreads !== undefined && !(isRecord(projectThreads) && Object.values(projectThreads).every(isRecord))) {
    return { kind: 'unreadable' };
  }
  const sessions = Object.values(data.sessions as Record<string, unknown>);
  if (!sessions.every((s) => isRecord(s) && typeof s.profile === 'string')) return { kind: 'unreadable' };
  const agents = data.agents as unknown[];
  if (!agents.every((a) => isRecord(a) && typeof a.slug === 'string' && typeof a.displayName === 'string')) return { kind: 'unreadable' };
  const channels = data.channels as unknown[];
  if (!channels.every((c) => isRecord(c) && typeof c.id === 'string' && isArray(c.memberSlugs))) return { kind: 'unreadable' };
  return { kind: 'ok', history: data as unknown as BoundaryHistoryFile };
}

/** The counts the renderer sees for one import line; ids stay in the main process. */
export function importCount(line: SessionsImportProfileLine, label: string | null): ChatHistoryImportCount {
  const zero = { imported: 0, skipped: 0, renamed: 0, refused: 0, tooLarge: 0, invalid: 0, failed: 0 };
  if (line.status === 'profile_missing') return { profile: line.profile, label, sessions: line.sessions, missing: true, ...zero };
  return {
    profile: line.profile,
    label,
    sessions: line.sessions,
    missing: false,
    imported: line.imported,
    skipped: line.skipped,
    renamed: line.renamed,
    refused: line.refused,
    tooLarge: line.tooLarge,
    invalid: line.invalid,
    failed: line.failed,
  };
}

/** Counts and session ids for the debug log: never titles or text. */
export function importLogData(line: SessionsImportProfileLine): Record<string, unknown> {
  if (line.status === 'profile_missing') return { profile: line.profile, sessions: line.sessions, status: 'profile_missing' };
  return {
    profile: line.profile,
    sessions: line.sessions,
    imported: line.imported,
    skipped: line.skipped,
    detached: line.detached,
    renamed: line.renamed,
    refused: line.refused,
    tooLarge: line.tooLarge,
    invalid: line.invalid,
    failed: line.failed,
    failedIds: line.ids.failed,
    complete: line.complete,
  };
}

/** What the panel says for a failed import. */
export function importFailureText(outcome: Extract<SessionsImportOutcome, { kind: 'failed' }>): string {
  if (outcome.error === 'hermes_not_running') {
    return 'The agent isn’t running, so chats can’t be imported. Start it and try again.';
  }
  if (outcome.error === 'bad_input') {
    return outcome.message
      ? `The stack couldn’t read that export: ${outcome.message}`
      : 'The stack couldn’t read that export.';
  }
  return outcome.message ? `The import failed (${outcome.error}): ${outcome.message}` : `The import failed (${outcome.error}).`;
}
