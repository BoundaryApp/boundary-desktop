/**
 * One person's keys in an add-on instance, through the commands the add-on's manifest names in
 * `share.memberKeys` (ADR 0076; stack v0.3.21: Vikunja's `todo.sh key create|revoke|list --json`).
 * Twenty keeps its own runner, crmKeys.ts, which also reads the shapes of trees before v0.3.21.
 *
 * Each command speaks the host script protocol: one done line, `{"phase":"done","id","token"}`
 * for create, `{"phase":"done"}` for revoke, `{"phase":"done","keys":[{"id","name"}]}` for list,
 * or an error line `{"phase":"error","error","step","message","logTail"}`. Boundary adds
 * `--slug S`, and for an instance on another server `--owner-stdin` with the owner's sign-in as
 * one JSON object on stdin, so it is on no command line or environment.
 *
 * Nothing thrown or returned other than the minted token repeats a key, the owner's password or
 * the stack's message text.
 */
import { isRecord } from '../../../shared/utils/isRecord';
import type { StackScripts } from './addonInstances';
import type { ShareableAddon } from './addonShare';
import { runScriptJson, type AddonScript } from './addonScript';
import { THIS_HOST } from '../../thisHost';

/** Why a call failed: the protocol's error names, `no_stack`, and `unexpected` for anything else. */
export type MemberKeyFailure =
  | 'local_off'
  | 'login_refused'
  | 'no_access'
  | 'server_unreachable'
  | 'certificate_untrusted'
  | 'not_found'
  | 'bad_input'
  | 'command_failed'
  | 'no_stack'
  | 'unexpected';

const MESSAGES: Record<MemberKeyFailure, string> = {
  local_off: `That server isn’t running on ${THIS_HOST}. Turn it on and try again.`,
  login_refused: 'The server refused the owner’s sign-in.',
  no_access: 'That account can’t manage keys on this server.',
  server_unreachable: 'The server isn’t answering.',
  certificate_untrusted:
    'The agent stack couldn’t verify the HTTPS certificate at the server’s address, so it didn’t sign in. The server may be answering normally.',
  not_found: 'The server has no key with that id.',
  bad_input: 'The agent stack refused the key command.',
  command_failed: 'The server refused the request.',
  no_stack: `The agent stack isn’t on ${THIS_HOST}.`,
  unexpected: 'The agent stack answered with something this version of the app can’t read.',
};

const RENAMED: Readonly<Record<string, MemberKeyFailure>> = { bad_slug: 'bad_input', no_permission: 'no_access', unreachable: 'server_unreachable', failed: 'command_failed' };

export class MemberKeyError extends Error {
  constructor(readonly reason: MemberKeyFailure) {
    super(MESSAGES[reason]);
    this.name = 'MemberKeyError';
  }
}

/** An owner's sign-in, kept as `{email, password}`; `ownerField` says what the add-on calls the first. */
export interface MemberKeyOwner {
  email: string;
  password: string;
}

export interface MemberKeyTarget {
  /** The instance; `main` is the stack's own server, which signs in by itself. */
  slug: string;
  /** Needed for an instance on another server. */
  owner?: MemberKeyOwner;
  /** The add-on's name for the owner's first sign-in field (the catalog's `share.ownerFields`). */
  ownerField?: 'email' | 'username';
}

const SCRIPTS = new Set<string>(['crm.sh', 'todo.sh', 'budget.sh', 'vault.sh']);
const SCRIPT_RE = /^scripts\/([a-z][a-z0-9-]*\.sh)$/;
const KEY_TIMEOUT_MS = 120_000;
const NAME_MAX = 64;

/**
 * A key name every `memberKeys` command takes: letters, digits, `.`, `_` and `-`, 1 to 64 of them
 * (Vikunja's rule at v0.3.21). `Ada · Book club` becomes `Ada.Book-club`.
 */
export function portableKeyName(name: string): string {
  const portable = name
    .replace(/\s*·\s*/g, '.')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/[-.]{2,}/g, (run) => (run.includes('.') ? '.' : '-'))
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, NAME_MAX);
  return portable || 'member';
}

/** The script and its leading arguments, from a manifest argv such as `scripts/todo.sh key create --json`. */
function commandOf(argv: readonly string[] | undefined): { script: AddonScript; args: string[] } {
  const script = argv?.[0] ? SCRIPT_RE.exec(argv[0])?.[1] : undefined;
  if (!argv || !script || !SCRIPTS.has(script)) throw new MemberKeyError('unexpected');
  return { script: script as AddonScript, args: argv.slice(1) };
}

async function run(
  stack: StackScripts,
  argv: readonly string[] | undefined,
  target: MemberKeyTarget,
  args: string[]
): Promise<Record<string, unknown>> {
  const command = commandOf(argv);
  const owner = target.slug !== 'main' ? (target.owner ?? null) : null;
  const field = target.ownerField ?? 'email';
  const outcome = await runScriptJson({
    runScript: stack.runScript,
    script: command.script,
    args: [...command.args, ...args, '--slug', target.slug, ...(owner ? ['--owner-stdin'] : [])],
    env: stack.env,
    ...(owner ? { input: { [field]: owner.email, password: owner.password }, secretKeys: [field, 'password'] } : {}),
    timeoutMs: KEY_TIMEOUT_MS,
  });
  const line = outcome.objects.find((object) => object.phase === 'done' || object.phase === 'error');
  if (outcome.code === 0 && line?.phase === 'done') return line;
  const error = line?.phase === 'error' && typeof line.error === 'string' ? line.error : null;
  if (error && error in MESSAGES && error !== 'no_stack' && error !== 'unexpected') throw new MemberKeyError(error as MemberKeyFailure);
  if (error && RENAMED[error]) throw new MemberKeyError(RENAMED[error]);
  throw new MemberKeyError('unexpected');
}

const keysOf = (addon: ShareableAddon) => {
  if (!addon.memberKeys) throw new MemberKeyError('unexpected');
  return addon.memberKeys;
};

/** Makes a key named for one member at `access`. */
export async function createMemberKey(
  stack: StackScripts,
  addon: ShareableAddon,
  input: MemberKeyTarget & { name: string; access: 'read' | 'write' }
): Promise<{ id: string; token: string }> {
  const done = await run(stack, keysOf(addon).create, input, ['--name', portableKeyName(input.name), '--access', input.access]);
  const { id, token } = done;
  if (typeof id !== 'string' || typeof token !== 'string' || !id || !token) throw new MemberKeyError('unexpected');
  return { id, token };
}

/** Revokes a key by id; one the server doesn't have is `not_found`. */
export async function revokeMemberKey(stack: StackScripts, addon: ShareableAddon, input: MemberKeyTarget & { id: string }): Promise<void> {
  await run(stack, keysOf(addon).revoke, input, ['--id', input.id]);
}

/** The keys made for `name`. */
export async function listMemberKeys(
  stack: StackScripts,
  addon: ShareableAddon,
  input: MemberKeyTarget & { name: string }
): Promise<Array<{ id: string; name: string }>> {
  const done = await run(stack, keysOf(addon).list, input, ['--name', portableKeyName(input.name)]);
  const keys = Array.isArray(done.keys) ? done.keys.filter(isRecord) : [];
  return keys
    .filter((key) => typeof key.id === 'string' && typeof key.name === 'string')
    .map((key) => ({ id: key.id as string, name: key.name as string }));
}

/** The name the sign-in check lists keys under; no key is ever made with it. */
const OWNER_LOGIN_PROBE = 'Boundary sign-in check';

/** Checks an owner's sign-in the way making keys will use it, by listing keys: nothing is made. */
export async function checkMemberOwnerLogin(stack: StackScripts, addon: ShareableAddon, target: MemberKeyTarget): Promise<void> {
  await listMemberKeys(stack, addon, { ...target, name: OWNER_LOGIN_PROBE });
}
