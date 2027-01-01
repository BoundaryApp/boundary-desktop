/** Terminal and keychain steps the signing commands share. */
import { execFileSync, spawnSync } from 'node:child_process';
import { errorText } from '../../src/shared/utils/errorText';

/** The catalog's active signing key's item in the login keychain. */
export const CATALOG_KEYCHAIN_SERVICE = 'boundary-confidential-catalog';

/** The active signing key from the login keychain. macOS asks the person first. */
export function activeKey(service: string): string {
  try {
    return execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new Error('The signing key wasn’t read from the keychain. Nothing was published.');
  }
}

/** Runs a command's work, printing an error as one line and exiting 1. */
export async function main(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(errorText(error, 'Failed.'));
    process.exitCode = 1;
  }
}

/** A line typed at the terminal; `hidden` keeps it off the screen. */
export function ask(question: string, hidden = false): string {
  process.stderr.write(`${question} `);
  const flags = hidden ? '-rs' : '-r';
  const answered = spawnSync('/bin/bash', ['-c', `IFS= read ${flags} line && printf %s "$line"`], { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8' });
  if (hidden) process.stderr.write('\n');
  if (answered.status !== 0) throw new Error('Stopped.');
  return answered.stdout;
}

/** Keys are shown and asked for only where a person is at the terminal, never into a log or a pipe. */
export function requireTerminal(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run this yourself in a terminal.');
}
