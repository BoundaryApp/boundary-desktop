import type {
  VikunjaAccess,
  VikunjaConnectError,
  VikunjaConnectInput,
  VikunjaConnectResult,
} from '../../../shared/types/addons';
import { isRecord } from '../../../shared/utils/isRecord';
import { THIS_HOST } from '../../thisHost';
import { vikunjaSlugProblem, vikunjaUrlProblem, vikunjaWebAddress } from '../../../shared/vikunjaStores';
import type { StackFiles } from '../stackHost/types';
import { storedBeforeFailure, outcomeText, type AddonScriptOutcome, type PlainOutcome } from './addonScript';
import { readVikunjaEnabled, readVikunjaInstances } from './vikunjaAddon';
import { isOneOf } from '../../../shared/utils/isOneOf';

// Todo lists' list stores (CR 0051 R1, stack main 13f4732): a Vikunja reached by URL, connected
// with `addon.sh connect vikunja --instance <slug>`. The stack checks both tokens against
// `<url>/api/v2/mcp` (todo.sh connect), stores the instance and reloads Hermes, which registers
// it as `todos-<slug>`. Tokens go to the script's stdin only; logs take slugs, codes and outcomes.

/** The connect hook checks each token with a 20 s limit, then Hermes reloads. */
const CONNECT_TIMEOUT_MS = 300_000;
const CONFIGURE_TIMEOUT_MS = 60_000;
const SECRET_KEYS = ['token_ro', 'token_rw'] as const;

/** The stack's connect errors Boundary has its own line for. Others show the stack's message. */
export const VIKUNJA_CONNECT_COPY: Partial<Record<VikunjaConnectError, string>> = {
  login_refused: 'Vikunja refused a token. Check it was copied whole and hasn’t been deleted.',
  no_mcp: 'That server has no MCP endpoint. Todo lists needs Vikunja 2.7 or later.',
  server_unreachable: 'No answer from that address. Check the URL and that the server is up.',
  certificate_untrusted: 'The agent stack couldn’t verify that server’s HTTPS certificate. Check the address and the certificate.',
  timeout: 'That server didn’t answer within 20 seconds.',
  ro_can_write: 'The read-only token can make changes. Create one with read permissions only.',
  rw_cant_write: 'The read-write token can’t make changes. Give it write permissions for projects and tasks.',
  missing_token: 'Write access needs a read-write token, and read access needs a read-only one.',
  exists: 'A list store with that name is already connected.',
};

const STACK_ERRORS: readonly VikunjaConnectError[] = [
  'bad_input',
  'bad_value',
  'local_mismatch',
  'local_off',
  'missing_token',
  'login_refused',
  'no_mcp',
  'server_unreachable',
  'certificate_untrusted',
  'timeout',
  'ro_can_write',
  'rw_cant_write',
  'exists',
];

/** Validates what the renderer sent for a connect. Throws a line the person can act on. */
export function vikunjaConnectInput(raw: unknown): VikunjaConnectInput {
  if (!isRecord(raw)) throw new Error('Nothing to connect.');
  const slug = typeof raw.slug === 'string' ? raw.slug : '';
  const slugProblem = vikunjaSlugProblem(slug, THIS_HOST);
  if (slugProblem) throw new Error(slugProblem);
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  const urlProblem = vikunjaUrlProblem(url);
  if (urlProblem) throw new Error(urlProblem);
  if (raw.access !== 'read' && raw.access !== 'write') throw new Error('Pick what agents may do.');
  const access: VikunjaAccess = raw.access;
  const tokenRo = typeof raw.tokenRo === 'string' ? raw.tokenRo.trim() : '';
  const tokenRw = typeof raw.tokenRw === 'string' ? raw.tokenRw.trim() : '';
  if (access === 'write' && !tokenRw) throw new Error('Paste a read-write token.');
  if (access === 'read' && !tokenRo) throw new Error('Paste a read-only token.');
  return { slug, url, access, tokenRo, tokenRw, replace: raw.replace === true };
}

export interface VikunjaInstanceDeps {
  /** `addon.sh` with phase lines; `input` goes to stdin, `secretKeys` are redacted from output. */
  run(
    script: 'addon.sh',
    args: string[],
    options?: { input?: Record<string, unknown>; secretKeys?: readonly string[]; timeoutMs?: number }
  ): Promise<AddonScriptOutcome>;
  /** `addon.sh` commands that print no phase lines (`configure`). */
  plain(args: string[], options?: { input?: Record<string, unknown>; secretKeys?: readonly string[]; timeoutMs?: number }): Promise<PlainOutcome>;
  files(): StackFiles;
  /** `addon.sh enable vikunja --json`, under the caller's lock. */
  enable(): Promise<AddonScriptOutcome>;
  /** The add-on lock every install, removal and connect shares. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** After a store was connected or disconnected: give agents what changed. Never throws. */
  afterChange(): Promise<void>;
  /** Slugs, counts, codes and outcomes only. */
  log(message: string, data: Record<string, unknown>): void;
}

const isStackError = (code: string): code is VikunjaConnectError => isOneOf(STACK_ERRORS, code);

/** `saved`: the instance is stored though the connect failed (see VikunjaConnectResult). */
function connectFailure(outcome: AddonScriptOutcome, saved: boolean): VikunjaConnectResult {
  if (outcome.kind === 'error' && isStackError(outcome.error)) {
    return {
      ok: false,
      reason: outcome.error,
      message: VIKUNJA_CONNECT_COPY[outcome.error] ?? (outcome.message || outcome.error),
      saved,
    };
  }
  return { ok: false, reason: 'failed', message: outcomeText(outcome), saved };
}

const disconnectArgs = (slug: string) => ['disconnect', 'vikunja', '--instance', slug, '--json'];

/**
 * Connects a list store, under the add-on lock. When Todo lists is off this is the remote-only
 * first Get: after the connect, `configure vikunja {"local": false}` and `enable` turn the add-on
 * on without this Mac's server. If that fails, the store is disconnected again, so nothing stays.
 */
export function connectVikunjaInstance(deps: VikunjaInstanceDeps, input: VikunjaConnectInput): Promise<VikunjaConnectResult> {
  return deps.exclusive(async () => {
    const wasOn = await readVikunjaEnabled(deps.files());
    const stdin: Record<string, unknown> = { url: input.url, access: input.access };
    if (input.tokenRo) stdin.token_ro = input.tokenRo;
    if (input.tokenRw) stdin.token_rw = input.tokenRw;
    const outcome = await deps.run('addon.sh', ['connect', 'vikunja', '--instance', input.slug, ...(input.replace ? ['--force'] : []), '--json'], {
      input: stdin,
      secretKeys: SECRET_KEYS,
      timeoutMs: CONNECT_TIMEOUT_MS,
    });
    deps.log('connect', {
      slug: input.slug,
      access: input.access,
      replace: input.replace,
      addonOn: wasOn,
      outcome: outcome.kind,
      error: outcome.kind === 'error' ? outcome.error : null,
      step: outcome.kind === 'error' ? outcome.step : null,
    });

    /** Takes the store out again. True when it is gone (a store that was never there counts). */
    const undo = async (why: string): Promise<boolean> => {
      const removed = await deps.run('addon.sh', disconnectArgs(input.slug), { timeoutMs: CONNECT_TIMEOUT_MS });
      const gone = removed.kind === 'done' || (removed.kind === 'error' && removed.error === 'not_found');
      deps.log('connect undone', { slug: input.slug, why, outcome: removed.kind, error: removed.kind === 'error' ? removed.error : null, gone });
      return gone;
    };

    if (outcome.kind !== 'done') {
      // A failure after step register (the reload) leaves the instance stored. With the add-on
      // off nothing would use it, so a failed first Get takes it out again.
      let saved = storedBeforeFailure(outcome);
      if (saved && !wasOn) saved = !(await undo('connect'));
      return connectFailure(outcome, saved);
    }

    if (!wasOn) {
      const configured = await deps.plain(['configure', 'vikunja'], { input: { local: false }, secretKeys: [], timeoutMs: CONFIGURE_TIMEOUT_MS });
      deps.log('remote only configure', { code: configured.code });
      if (configured.code !== 0) {
        const saved = !(await undo('configure'));
        const last = configured.stderrTail.at(-1);
        return {
          ok: false,
          reason: 'failed',
          message: `addon.sh configure vikunja exited with code ${configured.code}${last ? `: ${last}` : ''}`,
          saved,
        };
      }
      const enabled = await deps.enable();
      deps.log('remote only enable', { outcome: enabled.kind, error: enabled.kind === 'error' ? enabled.error : null });
      if (enabled.kind !== 'done') {
        const saved = !(await undo('enable'));
        return { ok: false, reason: 'failed', message: outcomeText(enabled), saved };
      }
    }

    await deps.afterChange();
    return { ok: true };
  });
}

/** Disconnects a list store, under the add-on lock. One that's already gone counts as done. */
export function disconnectVikunjaInstance(deps: VikunjaInstanceDeps, slug: string): Promise<void> {
  return deps.exclusive(async () => {
    const outcome = await deps.run('addon.sh', disconnectArgs(slug), { timeoutMs: CONNECT_TIMEOUT_MS });
    deps.log('disconnect', { slug, outcome: outcome.kind, error: outcome.kind === 'error' ? outcome.error : null });
    if (outcome.kind !== 'done' && !(outcome.kind === 'error' && outcome.error === 'not_found')) {
      throw new Error(outcomeText(outcome));
    }
    await deps.afterChange();
  });
}

/**
 * The web address of a remote list store: its stored URL without a trailing slash or
 * `/api/v2/mcp`, as the stack normalises it. Null for an unknown slug, `main` (opened through
 * `addon.sh list`), or a URL that isn't http or https or holds a user name or password.
 */
export async function vikunjaOpenTarget(files: StackFiles, slug: string): Promise<string | null> {
  const store = (await readVikunjaInstances(files)).find((i) => i.slug === slug);
  if (!store || store.local) return null;
  const url = store.url.trim();
  if (vikunjaUrlProblem(url)) return null;
  return vikunjaWebAddress(url);
}
