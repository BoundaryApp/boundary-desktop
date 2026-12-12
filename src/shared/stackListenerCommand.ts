import { APP_NAME } from './buildIdentity';
/**
 * The listener's command on the stack's computer. `ssh-listener.sh setup` copies itself there
 * (`COMMAND_COPY` in the stack's `scripts/ssh-listener.sh`; CR 0045 R2).
 */
export const STACK_LISTENER_COMMAND = '~/.local/bin/sovereign-ssh-listener';

/** The first command on the stack's computer: sets the listener up and prints its public key (CR 0045 R4). */
export const STACK_LISTENER_SETUP_COMMAND = 'bash ssh-listener.sh setup';

/** Prints whether the listener runs, its NAT type and what needs the user (CR 0045 R3). */
export const STACK_LISTENER_STATUS_COMMAND = `${STACK_LISTENER_COMMAND} status`;

/**
 * The command the user runs on the stack's computer to let this install in: `allow <key>`, named
 * `<app name> on <computer name>`. The name is single-quoted for a POSIX shell, so `$`, backticks
 * and `"` stay literal and each `'` becomes `'\''`.
 */
export function allowCommand(publicKey: string, computerName: string): string {
  const name = `${APP_NAME} on ${computerName}`.replace(/'/g, `'\\''`);
  return `${STACK_LISTENER_COMMAND} allow ${publicKey} --name '${name}'`;
}
