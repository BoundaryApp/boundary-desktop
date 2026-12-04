import { runAddonScript, type AddonScriptLine } from '../../addons/addonScript';
import type { StackCommands } from '../../stackHost/types';
import { unfinishedOutcome } from './sessionsExport';

// `scripts/sessions.sh import --from DIR --json` (CR 0039 R1–R3, R5, R6), as checked in the script
// and `scripts/lib/sessions_move.py` at stack v0.3.17. One line per profile in the manifest:
//
//   {"phase":"profile","profile":P,"sessions":N,"imported":N,"skipped":N,"detached":N,
//    "renamed":N,"refused":N,"too_large":N,"invalid":N,"failed":N,"imported_ids":[...],
//    "skipped_ids":[...],"refused_ids":[...],"too_large_ids":[...],"invalid_ids":[...],
//    "failed_ids":[...],"renamed_ids":[...]}
//   {"phase":"profile","profile":P,"sessions":N,"status":"profile_missing"}
//
// then `{"phase":"done","action":"import","imported":N,…,"failed":N,"profile_missing":[P]}`.
// The first six id lists hold every id read once; `renamed_ids` is a subset of `imported_ids`
// (a clashing title imported as `<title> (<last 12 chars of id>)`). A done line with `failed` above
// 0 exits 1. Errors: `bad_input` (exit 2: no manifest.json, a listed file missing),
// `hermes_not_running` (exit 1), `command_failed` (exit 4). Lines carry counts and ids, never
// titles or message text. A v0.3.16 stack prints the counts without `renamed` and with only the
// four error id lists, and fails a batch on a clashing title instead of renaming.

export interface SessionsImportIds {
  imported: string[];
  skipped: string[];
  renamed: string[];
  refused: string[];
  tooLarge: string[];
  invalid: string[];
  failed: string[];
}

export type SessionsImportProfileLine =
  | { status: 'profile_missing'; profile: string; sessions: number }
  | {
      status: 'imported';
      profile: string;
      sessions: number;
      imported: number;
      skipped: number;
      detached: number;
      renamed: number;
      refused: number;
      tooLarge: number;
      invalid: number;
      failed: number;
      ids: SessionsImportIds;
      /** False when the line lacks v0.3.17's `imported_ids` and `renamed`: an older stack ran it. */
      complete: boolean;
    };

export type SessionsImportOutcome =
  | { kind: 'done'; profiles: SessionsImportProfileLine[] }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: string; message: string };

/** A long history takes a while to load; this is only a backstop. */
const IMPORT_TIMEOUT_MS = 30 * 60_000;

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];

/** A `profile` line of the import, or null for any other line. */
export function parseImportProfileLine(line: AddonScriptLine): SessionsImportProfileLine | null {
  if (line.phase !== 'profile' || typeof line.profile !== 'string' || !line.profile) return null;
  const base = { profile: line.profile, sessions: count(line.sessions) };
  if (line.status === 'profile_missing') return { status: 'profile_missing', ...base };
  return {
    status: 'imported',
    ...base,
    imported: count(line.imported),
    skipped: count(line.skipped),
    detached: count(line.detached),
    renamed: count(line.renamed),
    refused: count(line.refused),
    tooLarge: count(line.too_large),
    invalid: count(line.invalid),
    failed: count(line.failed),
    ids: {
      imported: ids(line.imported_ids),
      skipped: ids(line.skipped_ids),
      renamed: ids(line.renamed_ids),
      refused: ids(line.refused_ids),
      tooLarge: ids(line.too_large_ids),
      invalid: ids(line.invalid_ids),
      failed: ids(line.failed_ids),
    },
    complete: Array.isArray(line.imported_ids) && typeof line.renamed === 'number',
  };
}

export interface SessionsImportRun {
  commands: Pick<StackCommands, 'runScript' | 'scriptEnv'>;
  /** An absolute export folder on the stack host, holding `manifest.json`. */
  from: string;
  onProfile?: (line: SessionsImportProfileLine) => void;
  signal?: AbortSignal;
  /** Added to the script's environment; the `test:stack` case points `SESSIONS_PY` at a throwaway container. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs the import and reads its lines. A done line is a result even when the script exits 1
 * because some sessions failed. Never rejects for a script failure; the outcome names it.
 */
export async function runSessionsImport(run: SessionsImportRun): Promise<SessionsImportOutcome> {
  const env = { ...(await run.commands.scriptEnv([])), ...run.env };
  const profiles: SessionsImportProfileLine[] = [];
  const outcome = await runAddonScript({
    runScript: run.commands.runScript,
    script: 'sessions.sh',
    args: ['import', '--from', run.from, '--json'],
    env,
    timeoutMs: IMPORT_TIMEOUT_MS,
    signal: run.signal,
    onLine: (line) => {
      const parsed = parseImportProfileLine(line);
      if (!parsed) return;
      profiles.push(parsed);
      run.onProfile?.(parsed);
    },
  });
  if (outcome.kind === 'done') {
    if (outcome.done.action !== 'import') {
      return { kind: 'failed', error: 'command_failed', message: 'sessions.sh ended with a result that isn’t an import' };
    }
    return { kind: 'done', profiles };
  }
  return unfinishedOutcome(outcome, run.signal);
}
