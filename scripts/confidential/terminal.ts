/** Terminal and keychain steps the catalog commands share. */
import { spawnSync } from 'node:child_process';
import { errorText } from '../../src/shared/utils/errorText';

/** The active signing key's item in the login keychain. */
export const KEYCHAIN_SERVICE = 'boundary-confidential-catalog';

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
