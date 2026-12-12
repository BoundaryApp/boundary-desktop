/**
 * Read helpers for `host_run`: system programs that only read but can't run under the sandbox
 * profile. `ps` and `top` are setuid, which Seatbelt refuses; `log` exits with "Cannot run while
 * sandboxed"; `smbutil` can't reach the SMB client from inside it (all checked 2026-12-07).
 *
 * A command whose first stage is one of these, written as plain words, runs that stage outside the
 * sandbox with no shell, and the rest of the pipeline runs inside it with the helper's output on
 * its stdin: `log show --last 5m | grep -i panic`. Anything else runs wholly inside the sandbox.
 */

export interface ReadHelperSplit {
  /** Absolute program path, then its arguments. */
  argv: string[];
  /** The pipeline after the first `|`, run in the sandbox; null when there is none. */
  rest: string | null;
}

interface HelperRule {
  program: string;
  /** Whether these arguments only read. */
  allows(args: string[]): boolean;
}

const SMBUTIL_READS = new Set(['statshares', 'view', 'lookup', 'status']);

const HELPERS: Record<string, HelperRule> = {
  // `log show` reads the unified log; `log erase` and `log config` change it.
  log: { program: '/usr/bin/log', allows: (args) => args[0] === 'show' },
  ps: { program: '/bin/ps', allows: () => true },
  // Without -l, top is interactive and never exits.
  top: { program: '/usr/bin/top', allows: (args) => args.includes('-l') },
  smbutil: { program: '/usr/bin/smbutil', allows: (args) => SMBUTIL_READS.has(args[0] ?? '') },
};

/** Characters a plain word may hold outside quotes. */
const PLAIN = /^[A-Za-z0-9_./:=,@%+\-^]$/;

/**
 * Splits off the first pipeline stage as argv when it is plain words: unquoted plain characters,
 * single quotes, or double quotes holding no `$`, backquote or backslash. Returns null for anything
 * a shell would expand or redirect, so that case runs inside the sandbox instead.
 */
export function splitFirstStage(command: string): { words: string[]; rest: string | null } | null {
  const words: string[] = [];
  let current = '';
  let inWord = false;
  let i = 0;
  const end = (): void => {
    if (inWord) words.push(current);
    current = '';
    inWord = false;
  };
  while (i < command.length) {
    const ch = command[i];
    if (ch === ' ' || ch === '\t') {
      end();
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (command[i + 1] === '|') return null;
      end();
      const rest = command.slice(i + 1).trim();
      return rest && words.length ? { words, rest } : null;
    }
    if (ch === "'" || ch === '"') {
      const close = command.indexOf(ch, i + 1);
      if (close === -1) return null;
      const inner = command.slice(i + 1, close);
      if (ch === '"' && /[$`\\]/.test(inner)) return null;
      current += inner;
      inWord = true;
      i = close + 1;
      continue;
    }
    if (!PLAIN.test(ch)) return null;
    current += ch;
    inWord = true;
    i += 1;
  }
  end();
  return words.length ? { words, rest: null } : null;
}

/** The helper split for `command`, or null when it runs wholly in the sandbox. */
export function readHelperSplit(command: string): ReadHelperSplit | null {
  const split = splitFirstStage(command.trim());
  if (!split) return null;
  const [name, ...args] = split.words;
  const rule = Object.entries(HELPERS).find(([key, helper]) => name === key || name === helper.program)?.[1];
  if (!rule || !rule.allows(args)) return null;
  return { argv: [rule.program, ...args], rest: split.rest };
}
