import { describe, expect, it } from 'vitest';
import { SCRIPT_CANCELLED } from '../../../stackHost/localScript';
import type { RunScriptOptions, StackCommands } from '../../../stackHost/types';
import { parseImportProfileLine, runSessionsImport } from '../sessionsImport';

// The fake prints the lines `scripts/sessions.sh import --json` prints at stack v0.3.17 (its
// header, `cmd_import`, and `cmd_import` in scripts/lib/sessions_move.py), with the same exit codes:
// a done line with failed above 0 exits 1.

type Fake = { stdout: string[]; code: number };

function commands(fake: Fake, seen: { script?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {}) {
  const runScript: StackCommands['runScript'] = async (script, args, options: RunScriptOptions) => {
    Object.assign(seen, { script, args, env: options.env });
    for (const line of fake.stdout) options.onStdout(line);
    return fake.code;
  };
  return { runScript, scriptEnv: async () => ({ PATH: '/bin', COMPOSE_PROJECT_NAME: 'p' }) };
}

const DEFAULT_LINE = {
  phase: 'profile',
  profile: 'default',
  sessions: 5,
  imported: 3,
  skipped: 1,
  detached: 0,
  renamed: 1,
  refused: 0,
  too_large: 0,
  invalid: 0,
  failed: 1,
  imported_ids: ['a', 'b', 'c'],
  skipped_ids: ['d'],
  refused_ids: [] as string[],
  too_large_ids: [] as string[],
  invalid_ids: [] as string[],
  failed_ids: ['e'],
  renamed_ids: ['b'],
};
const MISSING_LINE = { phase: 'profile', profile: 'coder', sessions: 2, status: 'profile_missing' };
const DONE_LINE = {
  phase: 'done',
  action: 'import',
  imported: 3,
  skipped: 1,
  detached: 0,
  renamed: 1,
  refused: 0,
  too_large: 0,
  invalid: 0,
  failed: 1,
  profile_missing: ['coder'],
};

describe('parseImportProfileLine', () => {
  it('reads v0.3.17 counts and every id list', () => {
    expect(parseImportProfileLine(DEFAULT_LINE)).toEqual({
      status: 'imported',
      profile: 'default',
      sessions: 5,
      imported: 3,
      skipped: 1,
      detached: 0,
      renamed: 1,
      refused: 0,
      tooLarge: 0,
      invalid: 0,
      failed: 1,
      ids: { imported: ['a', 'b', 'c'], skipped: ['d'], renamed: ['b'], refused: [], tooLarge: [], invalid: [], failed: ['e'] },
      complete: true,
    });
  });

  it('reads a profile_missing line', () => {
    expect(parseImportProfileLine(MISSING_LINE)).toEqual({ status: 'profile_missing', profile: 'coder', sessions: 2 });
  });

  it('marks a v0.3.16 line, which has no renamed count or imported_ids, as incomplete', () => {
    const line = parseImportProfileLine({
      phase: 'profile',
      profile: 'default',
      sessions: 2,
      imported: 0,
      skipped: 0,
      detached: 0,
      refused: 0,
      too_large: 0,
      invalid: 0,
      failed: 2,
      refused_ids: [],
      too_large_ids: [],
      invalid_ids: [],
      failed_ids: ['x', 'y'],
    });
    expect(line).toMatchObject({ status: 'imported', renamed: 0, failed: 2, complete: false, ids: { imported: [], failed: ['x', 'y'] } });
  });

  it('ignores other lines and bad values', () => {
    expect(parseImportProfileLine({ phase: 'done' })).toBeNull();
    expect(parseImportProfileLine({ phase: 'profile', profile: '' })).toBeNull();
    expect(parseImportProfileLine({ phase: 'profile', profile: 'p', imported: -1, failed_ids: [1, 'z'] })).toMatchObject({
      imported: 0,
      ids: { failed: ['z'] },
    });
  });
});

describe('runSessionsImport', () => {
  it('runs import with --from and --json, and keeps a done line that exits 1 as a result', async () => {
    const seen: { script?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {};
    const profiles: string[] = [];
    const outcome = await runSessionsImport({
      commands: commands({ stdout: [DEFAULT_LINE, MISSING_LINE, DONE_LINE].map((l) => JSON.stringify(l)), code: 1 }, seen),
      from: '/x/Boundary history 2026-11-20',
      env: { SESSIONS_PY: 'py' },
      onProfile: (line) => profiles.push(line.profile),
    });
    expect(seen.script).toBe('scripts/sessions.sh');
    expect(seen.args).toEqual(['import', '--from', '/x/Boundary history 2026-11-20', '--json']);
    expect(seen.env).toMatchObject({ COMPOSE_PROJECT_NAME: 'p', SESSIONS_PY: 'py' });
    expect(profiles).toEqual(['default', 'coder']);
    expect(outcome.kind).toBe('done');
    if (outcome.kind !== 'done') return;
    expect(outcome.profiles.map((p) => p.status)).toEqual(['imported', 'profile_missing']);
  });

  it('names hermes_not_running and bad_input', async () => {
    for (const [error, code] of [
      ['hermes_not_running', 1],
      ['bad_input', 2],
    ] as const) {
      const outcome = await runSessionsImport({
        commands: commands({ stdout: [JSON.stringify({ phase: 'error', error, message: 'm', step: 'profiles' })], code }),
        from: '/x',
      });
      expect(outcome).toEqual({ kind: 'failed', error, message: 'm' });
    }
  });

  it('refuses a done line that isn’t an import', async () => {
    const outcome = await runSessionsImport({
      commands: commands({ stdout: ['{"phase":"done","action":"export"}'], code: 0 }),
      from: '/x',
    });
    expect(outcome).toMatchObject({ kind: 'failed', error: 'command_failed' });
  });

  it('reports a cancelled run', async () => {
    const outcome = await runSessionsImport({ commands: commands({ stdout: [JSON.stringify(DEFAULT_LINE)], code: SCRIPT_CANCELLED }), from: '/x' });
    expect(outcome).toEqual({ kind: 'cancelled' });
  });
});
