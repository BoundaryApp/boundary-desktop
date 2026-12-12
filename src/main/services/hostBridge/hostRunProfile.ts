import path from 'node:path';
import type { PredictedWrite } from './hostRunPredict';

/**
 * The Seatbelt profile one `host_run` call runs under (ADR 0077 §1; reads only unless the call carries a write allow).
 *
 * What it enforces, checked against `sandbox-exec` on macOS 26 (2026-12-07):
 * - File writes are denied everywhere except the call's scratch folder and the `/dev` nodes a
 *   shell needs.
 * - Reads and writes are denied under each path in `denyPaths` (the Standard list and the floor).
 * - All network use is denied, unix sockets included, so the Docker socket is out of reach.
 * - Signals reach only processes in the same sandbox, so a call can't stop other apps.
 * - Preference writes through `cfprefsd` (`defaults write`) are denied.
 * - Programs in the scratch folder can't run, and neither can the programs in `denyExec`.
 *
 * What it doesn't stop: `(deny appleevent-send)` had no effect on `osascript` in the same check,
 * so Apple Events are blocked only by denying the programs that send them. A program that talks
 * to another system service over Mach could still ask that service to act; tightening Mach to an
 * allowlist waits on a trace of what reads need, as the CDP filter did (ADR 0027 §5).
 *
 * Seatbelt also refuses setuid programs (`ps`, `top`) and some programs refuse to run sandboxed
 * (`log`). Those run outside the profile when they qualify as read helpers (`hostRunCommand.ts`).
 */

export interface HostRunProfileInput {
  /** The one folder the call may write to; it also becomes `TMPDIR`. */
  scratchDir: string;
  /** Neither readable nor writable. Real paths: Seatbelt matches after symlinks resolve. */
  denyPaths: readonly string[];
  /** Programs that may not run, by absolute path. */
  denyExec: readonly string[];
  /** Mach services that may not be looked up. */
  denyMach: readonly string[];
  /** Paths this one call may also write, predicted from its command (phase 2). */
  writeAllow?: HostRunWriteAllow;
}

/** What a call may write besides its scratch folder. Real paths; denied paths stay unwritable. */
export interface HostRunWriteAllow {
  literals: string[];
  subpaths: string[];
  /** SBPL regex sources, matched against the whole path. */
  regexes: string[];
}

/** A file's own path for single-file operations, the folder and everything under it for trees. */
export function writeAllowFor(writes: PredictedWrite[]): HostRunWriteAllow {
  const allow: HostRunWriteAllow = { literals: [], subpaths: [], regexes: [] };
  for (const write of writes) {
    if (write.op === 'delete-tree' || write.op === 'create-dir') allow.subpaths.push(write.path);
    else allow.literals.push(write.path);
    if (write.tempPattern) allow.regexes.push(write.tempPattern);
  }
  return allow;
}

/**
 * SBPL string literal: backslash and quote are the only characters that need escaping. A regex
 * goes in the same way, with its backslashes doubled, because `#"..."` has no escape for a quote.
 */
export function sbplString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function subpaths(paths: readonly string[]): string {
  return paths.map((entry) => `(subpath ${sbplString(path.resolve(entry))})`).join(' ');
}

function literals(paths: readonly string[]): string {
  return paths.map((entry) => `(literal ${sbplString(entry)})`).join(' ');
}

function writeAllowLines(allow: HostRunWriteAllow | undefined): string[] {
  if (!allow) return [];
  const rules = [
    ...allow.literals.map((entry) => `(literal ${sbplString(entry)})`),
    ...allow.subpaths.map((entry) => `(subpath ${sbplString(entry)})`),
    ...allow.regexes.map((source) => `(regex ${sbplString(source)})`),
  ];
  return rules.length ? [`(allow file-write* ${rules.join(' ')})`] : [];
}

/** Later rules win in SBPL, so each narrowing rule follows the one it narrows. */
export function buildHostRunProfile(input: HostRunProfileInput): string {
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath ${sbplString(path.resolve(input.scratchDir))}) (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    ...writeAllowLines(input.writeAllow),
    '(deny network*)',
    '(deny user-preference-write)',
    '(deny lsopen)',
    '(deny appleevent-send)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    `(deny process-exec (subpath ${sbplString(path.resolve(input.scratchDir))})${input.denyExec.length ? ` ${literals(input.denyExec)}` : ''})`,
  ];
  if (input.denyMach.length) {
    lines.push(`(deny mach-lookup ${input.denyMach.map((name) => `(global-name ${sbplString(name)})`).join(' ')})`);
  }
  if (input.denyPaths.length) lines.push(`(deny file-read* file-write* ${subpaths(input.denyPaths)})`);
  return `${lines.join('\n')}\n`;
}
