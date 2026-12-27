import type {
  AliasAction,
  AliasConnectError,
  AliasConnectInput,
  AliasConnectResult,
  AliasServiceId,
  EmailAlias,
} from '../../../shared/types/addons';
import { ALIAS_SERVICES, aliasDomainProblem, aliasSlugProblem, aliasUrlProblem } from '../../../shared/emailAlias';
import { isOneOf } from '../../../shared/utils/isOneOf';
import { isRecord } from '../../../shared/utils/isRecord';
import { textOr } from '../../../shared/utils/coerce';
import type { StackFiles } from '../stackHost/types';
import { outcomeError, outcomeText, storedBeforeFailure, type AddonScriptOutcome } from './addonScript';
import { readAliasAccounts, readEmailAliasEnabled } from './emailAliasAddon';

// Email alias accounts and the aliases on them (CR 0049 R1, stack v0.3.24). `addon.sh connect
// email-alias` checks the key with the service (alias.sh connect) before it stores anything, and
// `alias.sh list|enable|disable|delete` work on the aliases the stack made. The key goes to the
// script's stdin only. Logs take account names, codes and counts, never an alias or a site.

/** The check has a 20 s limit per request to the service, then Hermes reloads. */
const CONNECT_TIMEOUT_MS = 300_000;
/** `list` reads the account's aliases a page at a time, each with a 20 s limit. */
const ALIAS_TIMEOUT_MS = 120_000;

const STACK_ERRORS: readonly AliasConnectError[] = [
  'bad_input',
  'login_refused',
  'server_unreachable',
  'timeout',
  'service_error',
  'exists',
];

/** The lines for errors Boundary words itself. `bad_input` and `service_error` keep the stack's message. */
const errorLine = (code: string, service: string): string | null => {
  switch (code) {
    case 'login_refused':
      return `${service} refused the API key. Check it was copied whole and hasn’t been deleted.`;
    case 'server_unreachable':
      return `No answer from ${service}. Check the address and that the service is up.`;
    case 'timeout':
      return `${service} took too long to answer.`;
    default:
      return null;
  }
};

export interface AliasDeps {
  /** A stack script with phase lines; `input` goes to stdin, `secretKeys` are redacted from output. */
  run(
    script: 'addon.sh' | 'alias.sh',
    args: string[],
    options?: { input?: Record<string, unknown>; secretKeys?: readonly string[]; timeoutMs?: number }
  ): Promise<AddonScriptOutcome>;
  files(): StackFiles;
  /** `addon.sh enable email-alias --json`, under the caller's lock. */
  enable(): Promise<AddonScriptOutcome>;
  /** The add-on lock every install, removal and connect shares. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  log(message: string, data: Record<string, unknown>): void;
}

function knownSlug(raw: unknown): string {
  const slug = typeof raw === 'string' ? raw : '';
  const problem = aliasSlugProblem(slug);
  if (problem) throw new Error(problem);
  return slug;
}

/** Validates what the renderer sent for a connect. Throws a line the person can act on. */
export function aliasConnectInput(raw: unknown): AliasConnectInput {
  if (!isRecord(raw)) throw new Error('Nothing to connect.');
  const slug = knownSlug(raw.slug);
  if (raw.service !== 'simplelogin' && raw.service !== 'addy') throw new Error('Pick SimpleLogin or addy.io.');
  const service: AliasServiceId = raw.service;
  const url = textOr(raw.url, '').trim();
  const domain = textOr(raw.domain, '').trim().toLowerCase();
  const problem = aliasUrlProblem(url) ?? aliasDomainProblem(domain);
  if (problem) throw new Error(problem);
  const apiKey = textOr(raw.apiKey, '').trim();
  if (!apiKey) throw new Error('Paste an API key.');
  return { slug, service, url, apiKey, domain, replace: raw.replace === true };
}

function connectFailure(outcome: AddonScriptOutcome, service: string, saved: boolean): AliasConnectResult {
  if (outcome.kind === 'error' && isOneOf(STACK_ERRORS, outcome.error)) {
    const message =
      outcome.error === 'exists'
        ? 'An account with that name is already connected.'
        : (errorLine(outcome.error, service) ?? (outcome.message || outcome.error));
    return { ok: false, reason: outcome.error, message, saved };
  }
  return { ok: false, reason: 'failed', message: outcomeText(outcome), saved };
}

const isStored = async (deps: AliasDeps, slug: string): Promise<boolean> =>
  (await readAliasAccounts(deps.files())).some((a) => a.slug === slug);

const disconnectArgs = (slug: string) => ['disconnect', 'email-alias', '--instance', slug, '--json'];

/** Takes an account that was only now connected out again. True when nothing of it is left. */
async function takeOut(deps: AliasDeps, slug: string, why: string): Promise<boolean> {
  const removed = await deps.run('addon.sh', disconnectArgs(slug), { timeoutMs: CONNECT_TIMEOUT_MS });
  // The stack deletes the account before it reloads Hermes, so a failed reload still removed it.
  const gone = removed.kind === 'done' || !(await isStored(deps, slug));
  deps.log('connect undone', { slug, why, outcome: removed.kind, error: outcomeError(removed), gone });
  return gone;
}

/**
 * Connects an account, under the add-on lock. The first one also turns the add-on on, after the key
 * passed, so a wrong key fails before the image is built. If that fails, the account is taken out
 * again, unless it was already there.
 */
export function connectAliasAccount(deps: AliasDeps, input: AliasConnectInput): Promise<AliasConnectResult> {
  return deps.exclusive(async () => {
    const wasOn = await readEmailAliasEnabled(deps.files());
    const wasStored = await isStored(deps, input.slug);
    const service = ALIAS_SERVICES[input.service].name;
    const outcome = await deps.run(
      'addon.sh',
      ['connect', 'email-alias', '--instance', input.slug, ...(input.replace ? ['--force'] : []), '--json'],
      {
        input: {
          service: input.service,
          url: input.url,
          api_key: input.apiKey,
          ...(input.domain ? { domain: input.domain } : {}),
        },
        secretKeys: ['api_key'],
        timeoutMs: CONNECT_TIMEOUT_MS,
      }
    );
    deps.log('connect', {
      slug: input.slug,
      service: input.service,
      replace: input.replace,
      addonOn: wasOn,
      outcome: outcome.kind,
      error: outcomeError(outcome),
      step: outcome.kind === 'error' ? outcome.step : null,
    });

    if (outcome.kind !== 'done') {
      // A failure after step register (the reload) leaves the account stored. With the add-on off
      // nothing would use it, so a failed first connect takes it out again.
      // A script that stopped without a result names no step, so a new account is looked up; for a
      // replaced one only the step tells.
      const stored = wasStored ? storedBeforeFailure(outcome) : await isStored(deps, input.slug);
      return connectFailure(outcome, service, stored && (wasOn || wasStored || !(await takeOut(deps, input.slug, 'connect'))));
    }
    if (wasOn) return { ok: true };

    const enabled = await deps.enable();
    if (enabled.kind === 'done') return { ok: true };
    return { ok: false, reason: 'failed', message: outcomeText(enabled), saved: wasStored || !(await takeOut(deps, input.slug, 'enable')) };
  });
}

/** Disconnects an account, under the add-on lock. One that's already gone counts as done. */
export async function disconnectAliasAccount(deps: AliasDeps, rawSlug: unknown): Promise<void> {
  const slug = knownSlug(rawSlug);
  await deps.exclusive(async () => {
    const outcome = await deps.run('addon.sh', disconnectArgs(slug), { timeoutMs: CONNECT_TIMEOUT_MS });
    deps.log('disconnect', { slug, outcome: outcome.kind, error: outcomeError(outcome) });
    if (outcome.kind !== 'done' && outcomeError(outcome) !== 'not_found') throw new Error(outcomeText(outcome));
  });
}

function parseAlias(v: unknown): EmailAlias | null {
  if (!isRecord(v)) return null;
  const { id, address, origin, created, enabled } = v;
  if (typeof id !== 'string' || typeof address !== 'string' || typeof origin !== 'string') return null;
  if (typeof created !== 'string' || typeof enabled !== 'boolean') return null;
  return { id, address, origin, created, enabled };
}

/** Throws the line for an `alias.sh` command that didn't end with `done`. */
async function aliasFailure(deps: AliasDeps, slug: string, outcome: AddonScriptOutcome, missing: string): Promise<Error> {
  if (outcome.kind !== 'error') return new Error(outcomeText(outcome));
  if (outcome.error === 'not_found') return new Error(missing);
  const account = (await readAliasAccounts(deps.files())).find((a) => a.slug === slug);
  const service = account ? ALIAS_SERVICES[account.service].name : 'The alias service';
  return new Error(errorLine(outcome.error, service) ?? (outcome.message || outcome.error));
}

/** The aliases the stack made on an account, newest first, as `alias.sh list` orders them. */
export async function listAliases(deps: AliasDeps, rawSlug: unknown): Promise<EmailAlias[]> {
  const slug = knownSlug(rawSlug);
  const outcome = await deps.run('alias.sh', ['list', '--slug', slug, '--json'], { timeoutMs: ALIAS_TIMEOUT_MS });
  const rows = outcome.kind === 'done' && Array.isArray(outcome.done.aliases) ? outcome.done.aliases : null;
  deps.log('list', { slug, outcome: outcome.kind, error: outcomeError(outcome), count: rows?.length ?? null });
  if (outcome.kind !== 'done') throw await aliasFailure(deps, slug, outcome, `${slug} isn’t connected any more.`);
  if (!rows) throw new Error('The agent stack gave no alias list.');
  return rows.map(parseAlias).filter((a): a is EmailAlias => a !== null);
}

/** The ids `alias.sh` takes (alias_api.py `_ID_RE`), less one that would read as an option. */
const ALIAS_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const ACTIONS: readonly AliasAction[] = ['enable', 'disable', 'delete'];

/** Turns one of the stack's aliases on or off, or deletes it on the service. */
export async function changeAlias(deps: AliasDeps, rawSlug: unknown, id: unknown, action: unknown): Promise<void> {
  const slug = knownSlug(rawSlug);
  if (typeof id !== 'string' || !ALIAS_ID.test(id)) throw new Error('That alias has no usable id.');
  if (typeof action !== 'string' || !isOneOf(ACTIONS, action)) throw new Error('Unknown alias action.');
  const outcome = await deps.run('alias.sh', [action, '--slug', slug, '--id', id, '--json'], { timeoutMs: ALIAS_TIMEOUT_MS });
  deps.log(action, { slug, outcome: outcome.kind, error: outcomeError(outcome) });
  if (outcome.kind === 'done') return;
  // The stack answers `not_found` for a missing account and for a missing alias.
  throw await aliasFailure(deps, slug, outcome, 'That alias is no longer on the service. Refresh the list.');
}
