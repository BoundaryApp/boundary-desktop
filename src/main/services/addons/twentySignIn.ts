import fs from 'node:fs';
import path from 'node:path';
import { readStackEnv } from '../assistant/stackEnv';
import { stackFilesAt } from '../stackHost/activeStack';
import { localWorkspaceId } from './twentyWorkspaces';
import type { StackEndpoints, StackFiles } from '../stackHost/types';
import { copyThenClear, type SecretClipboard } from './secretClipboard';

const DEFAULT_PORT = 3000;

/** `crm.sh login-link` waits for a starting twenty-server; past this, open without signing in. */
export const LOGIN_LINK_TIMEOUT_MS = 60_000;

const WARN_NOT_SIGNED_IN = 'Boundary couldn’t sign you in to Twenty, so it opens at its sign-in page.';
const WARN_TIMED_OUT = 'Twenty took too long to answer, so it opens without signing in.';

/** The port Twenty publishes on: `TWENTY_PORT` from the stack's `.env`, 3000 when unset or invalid. */
export async function twentyPort(files: StackFiles): Promise<number> {
  const port = Number((await readStackEnv(files, 'stack', '.env')).TWENTY_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

/**
 * The owner account the stack generated: `TWENTY_USERNAME` and the password from
 * `TWENTY_PASSWORD`, or from the file `TWENTY_PASSWORD_FILE` names (relative to `root` unless
 * absolute). Null when either is missing or empty.
 */
export async function readOwnerLogin(
  root: string,
  files: StackFiles = stackFilesAt(root)
): Promise<{ username: string; password: string } | null> {
  const env = await readStackEnv(files, 'stack', '.env');
  const username = env.TWENTY_USERNAME?.trim();
  let password = env.TWENTY_PASSWORD?.trim();
  const file = env.TWENTY_PASSWORD_FILE?.trim();
  if (!password && file) {
    try {
      password = (await readPasswordFile(files, root, file)).trim();
    } catch {
      password = undefined;
    }
  }
  return username && password ? { username, password } : null;
}

/**
 * The file `TWENTY_PASSWORD_FILE` names. A path inside the stack folder is read through
 * `files`; an absolute path elsewhere on this Mac can't be, so it is read directly.
 */
async function readPasswordFile(files: StackFiles, root: string, file: string): Promise<string> {
  const resolved = path.resolve(root, file);
  const rel = path.relative(root, resolved);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return fs.promises.readFile(resolved, 'utf8');
  const text = await files.readText('stack', rel);
  if (text === null) throw new Error('The password file is missing.');
  return text;
}

/**
 * Why the open isn't signed in: `crm.sh login-link` exited non-zero (`failed`), ran past
 * `LOGIN_LINK_TIMEOUT_MS` or couldn't start (`timeout`), printed no usable link (`no_link`), or
 * the store has no local workspace to sign in to (`no_workspace`).
 */
export type TwentySignInMiss = 'failed' | 'timeout' | 'no_link' | 'no_workspace';

export interface TwentyLoginLink {
  url: string;
  signedIn: boolean;
  warning?: string;
  reason?: TwentySignInMiss;
}

/** How `crm.sh login-link` ended: its exit code and all of stdout. */
export interface LoginLinkRun {
  code: number;
  stdout: string;
}

export interface TwentyLoginLinkDeps {
  /** Runs `bash scripts/crm.sh <args>` on the stack host, from the stack folder. */
  runCrm(args: string[], options: { timeoutMs: number }): Promise<LoginLinkRun>;
  /** Twenty's port as the stack publishes it (`TWENTY_PORT`), for the plain address. */
  port: number;
  /** Turns `port` into a URL on this machine. */
  endpoints: Pick<StackEndpoints, 'portUrl'>;
  /** The stack's files, for the workspace store. */
  files: StackFiles;
}

/** The workspace Boundary opens; `crm.sh login-link` would pick it too when it exists. */
const SLUG = 'main';

// 124 timed out, 127 bash didn't start, 130 cancelled (StackCommands.runScript).
const DID_NOT_RUN = new Set([124, 127, 130]);

/**
 * The one line `crm.sh login-link` prints on success, `<workspace URL>verify?loginToken=<token>`,
 * or null when stdout is anything else.
 */
function parseLoginLink(stdout: string): string | null {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1) return null;
  let url: URL;
  try {
    url = new URL(lines[0]);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.pathname.endsWith('/verify') || !url.searchParams.get('loginToken')) return null;
  return lines[0];
}

/**
 * The address to open Twenty at. Asks the stack for a one-time sign-in link to the local
 * workspace with `crm.sh login-link --slug main` (CR 0023 R4), which signs in as the owner and
 * prints `<workspace URL>verify?loginToken=<token>`. The stack refuses a remote workspace and
 * fails when twenty-server isn't running. On any failure this returns the plain workspace
 * address and a warning. Nothing in the result repeats the token unless it is the link itself.
 */
export async function twentyLoginLink(deps: TwentyLoginLinkDeps): Promise<TwentyLoginLink> {
  const { runCrm, port, endpoints, files } = deps;
  const workspace = await localWorkspaceId(files, SLUG);
  const base = (workspace?.workspaceUrl || endpoints.portUrl(port, '', 'localhost')).replace(/\/+$/, '') + '/';
  const plain = (reason: TwentySignInMiss): TwentyLoginLink => ({
    url: base,
    signedIn: false,
    warning: reason === 'timeout' ? WARN_TIMED_OUT : WARN_NOT_SIGNED_IN,
    reason,
  });

  if (!workspace) return plain('no_workspace');
  let run: LoginLinkRun;
  try {
    run = await runCrm(['login-link', '--slug', SLUG], { timeoutMs: LOGIN_LINK_TIMEOUT_MS });
  } catch {
    return plain('failed');
  }
  if (DID_NOT_RUN.has(run.code)) return plain('timeout');
  if (run.code !== 0) return plain('failed');
  const url = parseLoginLink(run.stdout);
  return url ? { url, signedIn: true } : plain('no_link');
}

export interface CopyOwnerPasswordDeps {
  root: string;
  clipboard: SecretClipboard;
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** The stack's files; the folder `root` names when omitted. */
  files?: StackFiles;
}

/**
 * Puts the owner password on the clipboard and clears it 60 s later, if the clipboard still
 * holds it by then. False when the stack has no owner login.
 */
export async function copyOwnerPassword(deps: CopyOwnerPasswordDeps): Promise<boolean> {
  const { root, clipboard, setTimer = setTimeout, files = stackFilesAt(root) } = deps;
  const login = await readOwnerLogin(root, files);
  if (!login) return false;
  await copyThenClear(clipboard, login.password, setTimer);
  return true;
}
