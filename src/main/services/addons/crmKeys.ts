/**
 * Twenty API keys for one person, through the stack's `crm.sh key create|revoke|list`
 * (CR 0025 R1 and R3, stack v0.3.19; R4, v0.3.20).
 *
 * From stack v0.3.21 (scripts/crm.sh `cmd_key`/`key_finish`, scripts/lib/json-lines.sh) every
 * action takes `--json` and answers with one line: `{"phase":"done","id","token"}` for create,
 * `{"phase":"done"}` for revoke, `{"phase":"done","keys":[{"id","name","revoked"}]}` for list. A
 * failure is `{"phase":"error","error","step","message","logTail"}`, exiting 2 for `bad_input`,
 * `bad_slug` and `not_found`, 3 for `missing_settings` and 4 for the rest. Errors were renamed:
 * `no_permission` is `no_access`, `unreachable` is `server_unreachable`, `failed` is
 * `command_failed`. Before v0.3.21 only `list` took `--json`; create printed `{"id","token"}`,
 * list one `{"id","name","revoked"}` line per key, a failure one `{"error","message"}` line with
 * exit 4, and a bad call a `[crm] ERROR:` line on stderr with exit 1.
 *
 * `--slug main` (the default) is this machine's Twenty, which the stack signs in to with the
 * owner login in its `.env`. Another slug is a hosted workspace and needs the owner's login,
 * which the stack never stores. From v0.3.20 Boundary sends it on stdin with `--owner-stdin`
 * (R4), so it is in no command line or process environment on the stack's computer. An older
 * tree takes it from `TWENTY_OWNER_EMAIL` and `TWENTY_OWNER_PASSWORD` only.
 *
 * Nothing thrown or returned other than the minted token repeats a key, the owner's password or
 * the stack's message text.
 */
import type { StackFiles } from '../stackHost/types';
import type { StackScripts } from './addonInstances';
import { readStackFile, runScriptJson } from './addonScript';
import { isRecord } from '../../../shared/utils/isRecord';
import { APP_NAME } from '../../../shared/buildIdentity';
import { persistDebugLog } from '../../persistDebugLog';
import { redactSecrets } from '../secrets/redact';
import { THIS_HOST } from '../../thisHost';

/**
 * Why a call failed: the stack's error codes, `usage` for a refused call (exit 1), `no_stack`
 * when no stack folder resolves, and `unexpected` for output this build can't read.
 */
export type CrmKeyFailure =
  | 'local_off'
  | 'login_refused'
  | 'no_permission'
  | 'unreachable'
  | 'certificate'
  | 'no_role'
  | 'ambiguous_workspace'
  | 'not_found'
  | 'failed'
  | 'usage'
  | 'no_stack'
  | 'unexpected';

const MESSAGES: Record<CrmKeyFailure, string> = {
  local_off: `Twenty isn’t running on ${THIS_HOST}. Turn it on and try again.`,
  login_refused: 'Twenty refused the owner’s sign-in.',
  no_permission: 'That account can’t manage roles or API keys in this workspace.',
  unreachable: 'Twenty isn’t answering.',
  certificate:
    'The agent stack couldn’t verify the HTTPS certificate at Twenty’s address, so it didn’t sign in. Twenty may be answering normally.',
  no_role: 'Twenty is missing the roles setup makes and wouldn’t create them.',
  ambiguous_workspace:
    `That owner can enter more than one workspace on this server, so the agent stack can’t tell which one to use. Connect the workspace again so ${APP_NAME} can store which one it is, then try again.`,
  not_found: 'Twenty has no key with that id.',
  failed: 'Twenty refused the request.',
  usage: 'The agent stack refused the key command.',
  no_stack: `The agent stack isn’t on ${THIS_HOST}.`,
  unexpected: 'The agent stack answered with something this version of the app can’t read.',
};

const STACK_CODES = new Set<string>([
  'local_off',
  'login_refused',
  'no_permission',
  'unreachable',
  'no_role',
  'ambiguous_workspace',
  'not_found',
  'failed',
]);

/**
 * Stack v0.3.21's names for the codes above, v0.3.25's `certificate_untrusted`, and the refusals
 * that mean a bad call.
 */
const RENAMED: Readonly<Record<string, CrmKeyFailure>> = {
  no_access: 'no_permission',
  server_unreachable: 'unreachable',
  certificate_untrusted: 'certificate',
  command_failed: 'failed',
  bad_input: 'usage',
  bad_slug: 'usage',
};

export class CrmKeyError extends Error {
  constructor(readonly reason: CrmKeyFailure) {
    super(MESSAGES[reason]);
    this.name = 'CrmKeyError';
  }
}

/** A hosted workspace owner's sign-in (CR 0025 R3). */
export interface OwnerLogin {
  email: string;
  password: string;
}

export interface MintedKey {
  id: string;
  token: string;
}

export interface KeyTarget {
  /** The workspace; `main` (this machine's Twenty) when left out. */
  slug?: string;
  /** Needed for any slug but `main`. */
  owner?: OwnerLogin;
  /**
   * Send `owner` on stdin with `--owner-stdin` (CR 0025 R4, stack v0.3.20) rather than in the
   * environment. Set it from {@link ownerStdinAvailable}.
   */
  ownerStdin?: boolean;
  /**
   * The tree's `crm.sh key` speaks the host script protocol (stack v0.3.21): every action takes
   * `--json` and answers with one done line. Set it from {@link keyJsonLinesAvailable}.
   */
  jsonLines?: boolean;
}

/** Whether the stack's `crm.sh` takes the owner's login on stdin (CR 0025 R4, stack v0.3.20). */
export async function ownerStdinAvailable(files: StackFiles): Promise<boolean> {
  return (await readStackFile(files, 'scripts/crm.sh'))?.includes('--owner-stdin') ?? false;
}

/** Whether the stack's `crm.sh key` takes `--json` on every action (stack v0.3.21, `key_finish`). */
export async function keyJsonLinesAvailable(files: StackFiles): Promise<boolean> {
  return (await readStackFile(files, 'scripts/crm.sh'))?.includes('key_finish') ?? false;
}

/**
 * Why a hosted owner's sign-in is refused on a stack on another computer that predates CR 0025 R4
 * (stack v0.3.20): its `crm.sh key --slug` takes the owner's password only from the environment,
 * which on that computer lands on a command line other users can list.
 */
export const REMOTE_OWNER_LOGIN_TEXT =
  'Signing in as a hosted workspace’s owner needs agent stack v0.3.20 or later when the stack runs on another computer, so the owner’s password stays off that computer’s command line. Update the agent stack and try again.';

/**
 * How `crm.sh key` gets a hosted owner's login on this stack: on stdin when the tree has
 * `--owner-stdin` (CR 0025 R4); else in the environment, which only a stack on this Mac may use.
 */
export async function ownerLoginTransport(files: StackFiles, remote: boolean): Promise<{ ownerStdin: boolean; jsonLines: boolean }> {
  const ownerStdin = await ownerStdinAvailable(files);
  if (!ownerStdin && remote) throw new Error(REMOTE_OWNER_LOGIN_TEXT);
  return { ownerStdin, jsonLines: await keyJsonLinesAvailable(files) };
}

/** Signing in and creating a role can take a while on a cold Twenty. */
const KEY_TIMEOUT_MS = 120_000;

/** The hosted owner's login this call sends, or null for `main` and a call without one. */
function hostedOwner(target: KeyTarget): OwnerLogin | null {
  return target.owner && (target.slug ?? 'main') !== 'main' ? target.owner : null;
}

function envFor(stack: StackScripts, target: KeyTarget): NodeJS.ProcessEnv {
  const env = { ...stack.env };
  // A login in the app's own environment must never reach a call that didn't ask for one.
  delete env.TWENTY_OWNER_EMAIL;
  delete env.TWENTY_OWNER_PASSWORD;
  const owner = hostedOwner(target);
  if (owner && !target.ownerStdin) {
    env.TWENTY_OWNER_EMAIL = owner.email;
    env.TWENTY_OWNER_PASSWORD = owner.password;
  }
  return env;
}

async function runKey(stack: StackScripts, target: KeyTarget, args: string[]): Promise<Record<string, unknown>[]> {
  const owner = hostedOwner(target);
  const onStdin = owner !== null && target.ownerStdin === true;
  const outcome = await runScriptJson({
    runScript: stack.runScript,
    script: 'crm.sh',
    args: [
      'key',
      ...args,
      '--slug',
      target.slug ?? 'main',
      ...(onStdin ? ['--owner-stdin'] : []),
      ...(target.jsonLines && !args.includes('--json') ? ['--json'] : []),
    ],
    env: envFor(stack, target),
    ...(onStdin ? { input: { email: owner.email, password: owner.password }, secretKeys: ['email', 'password'] } : {}),
    timeoutMs: KEY_TIMEOUT_MS,
  });
  if (outcome.code === 0) return outcome.objects;
  const failure = failureOf(outcome.code, outcome.objects);
  logKeyFailure(target, args[0], outcome.code, outcome.objects, failure, owner);
  throw new CrmKeyError(failure);
}

function failureOf(code: number, lines: Record<string, unknown>[]): CrmKeyFailure {
  const error = lines.find((l) => typeof l.error === 'string')?.error;
  if (typeof error === 'string') {
    if (STACK_CODES.has(error)) return error as CrmKeyFailure;
    const renamed = RENAMED[error];
    if (renamed) return renamed;
  }
  if (code === 1) return 'usage';
  return code === 4 ? 'failed' : 'unexpected';
}

/** A JWT-shaped token: Twenty's API keys and access tokens. */
const TOKEN_SHAPE = /eyJ[\w-]*(?:\.[\w-]*)*/g;

/**
 * Logs a failed key call with the stack's error code, step and message, which the sheet's fixed
 * text leaves out. The message has the owner's login and any token removed; the log tail, which
 * names the owner, isn't logged.
 */
function logKeyFailure(
  target: KeyTarget,
  action: string,
  exit: number,
  lines: Record<string, unknown>[],
  reason: CrmKeyFailure,
  owner: OwnerLogin | null
): void {
  const line = lines.find((l) => typeof l.error === 'string');
  const text = typeof line?.message === 'string' ? line.message : '';
  persistDebugLog('addons', 'crm key failed', {
    action,
    slug: target.slug ?? 'main',
    exit,
    error: typeof line?.error === 'string' ? line.error : null,
    step: typeof line?.step === 'string' ? line.step : null,
    reason,
    message: redactSecrets(text, owner ? [owner.password, owner.email] : []).replace(TOKEN_SHAPE, '«token»').slice(0, 400),
  });
}

/** The done line of a v0.3.21 create, or the `{"id","token"}` line an older tree printed. */
const createdLine = (lines: Record<string, unknown>[]): Record<string, unknown> | undefined =>
  lines.find((line) => line.phase === 'done') ?? lines.find((line) => typeof line.id === 'string' && typeof line.token === 'string');

/** The key rows of a `list --json` reply: the done line's `keys` (v0.3.21), or a line per key. */
function keyRows(lines: Record<string, unknown>[]): Record<string, unknown>[] {
  const done = lines.find((line) => line.phase === 'done');
  if (done && Array.isArray(done.keys)) return done.keys.filter(isRecord);
  return lines.filter((line) => line.phase === undefined);
}

/** Mints a key named `name` (what Twenty shows as a record's creator) with the role for `access`. */
export async function createMemberKey(
  stack: StackScripts,
  input: KeyTarget & { name: string; access: 'read' | 'write' }
): Promise<MintedKey> {
  const lines = await runKey(stack, input, ['create', '--name', input.name, '--access', input.access]);
  const key = createdLine(lines);
  if (!key || typeof key.id !== 'string' || typeof key.token !== 'string' || !key.id || !key.token) throw new CrmKeyError('unexpected');
  return { id: key.id as string, token: key.token as string };
}

/** Revokes a key by id. A key already revoked succeeds; one Twenty doesn't know is `not_found`. */
export async function revokeMemberKey(stack: StackScripts, input: KeyTarget & { id: string }): Promise<void> {
  await runKey(stack, input, ['revoke', '--id', input.id]);
}

/** The active keys named `name`. Revoked keys aren't listed (Twenty 2.60.3 hides them). */
export async function listMemberKeys(
  stack: StackScripts,
  input: KeyTarget & { name: string }
): Promise<Array<{ id: string; name: string }>> {
  const lines = await runKey(stack, input, ['list', '--name', input.name, '--json']);
  return keyRows(lines)
    .filter((line) => typeof line.id === 'string' && typeof line.name === 'string' && line.revoked !== true)
    .map((line) => ({ id: line.id as string, name: line.name as string }));
}

/** The name the sign-in check lists keys under; no key is ever made with it. */
export const OWNER_LOGIN_PROBE = 'Boundary sign-in check';

/**
 * Checks a hosted workspace owner's sign-in the way minting will use it, with
 * `crm.sh key list --slug <slug>`: it signs in and reads the workspace's keys, so a refused
 * sign-in is `login_refused` and an account that can't manage keys is `no_permission`.
 */
export async function checkOwnerLogin(
  stack: StackScripts,
  input: { slug: string; owner: OwnerLogin; ownerStdin?: boolean }
): Promise<void> {
  await listMemberKeys(stack, { ...input, name: OWNER_LOGIN_PROBE });
}
