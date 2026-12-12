import type {
  AddonScriptResult,
  EmailAccount,
  EmailAccountInput,
  EmailMailbox,
  EmailMailboxesResult,
  EmailOverview,
  EmailSecurity,
  EmailSettingsInput,
} from '../../../shared/types/addons';
import { isEmailSlug, plainAllowed } from '../../../shared/emailAccount';
import { readStackEnv } from '../assistant/stackEnv';
import type { StackFiles } from '../stackHost/types';
import { accountState, parseIndexerLog, type AccountChange, type IndexerLog } from './emailIndexLog';
import { emailStatusError, parseEmailStatus, type EmailStatus } from './emailStatus';
import {
  enableAddon,
  findListEntry,
  flagOn,
  readStackFile,
  scriptFailure,
  type AddonScriptLine,
  type AddonScriptOutcome,
  type PlainOutcome,
} from './addonScript';
import { stackFilesAt } from '../stackHost/activeStack';
import { isRecord } from '../../../shared/utils/isRecord';

// The IMAP email add-on (stack v0.3.13). The stack keeps everything: `addon.sh configure email`
// stores settings and accounts, `addon.sh run email mailboxes` lists a mailbox, and the
// `email-indexer` container indexes. Boundary keeps no password: it goes from the sheet through
// main to the stdin of `configure` and is dropped. Nothing here logs an address, host, user,
// slug or mailbox name.

/** `run email mailboxes` builds the image on its first run. */
const MAILBOXES_TIMEOUT_MS = 900_000;
const CONFIGURE_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 60_000;
/** `run email status` starts a one-off email-indexer container; the image is already built while Email is on. */
const STATUS_TIMEOUT_MS = 120_000;

const BUSY_MESSAGE = 'Another add-on change is running. Try again in a moment.';

type EmailManifest = { instances?: { name?: unknown }; commands?: { mailboxes?: unknown; status?: unknown } };

async function readEmailManifest(files: StackFiles): Promise<EmailManifest | null> {
  const manifest = await readStackFile(files, 'addons/email/addon.json');
  if (manifest === null || (await readStackFile(files, 'scripts/addon.sh')) === null) return null;
  try {
    return JSON.parse(manifest) as EmailManifest;
  } catch {
    return null;
  }
}

/** The stack tree offers email: `addon.sh`, and a manifest with accounts as instances and a mailboxes command. */
export async function emailAvailable(files: StackFiles): Promise<boolean> {
  const m = await readEmailManifest(files);
  return m !== null && m.instances?.name === 'accounts' && Boolean(m.commands?.mailboxes);
}

/** The manifest has the `status` command (stack v0.3.19); older trees fall back to the indexer log alone. */
export async function emailStatusAvailable(files: StackFiles): Promise<boolean> {
  return Boolean((await readEmailManifest(files))?.commands?.status);
}

/**
 * `run email mailboxes` failure names (stack v0.3.19, CR 0031 R2), printed as
 * `{"error", "message"}` on stdout with exit 4. A name not listed here is shown as a listing
 * failure, as the stack asks for unknown names.
 */
const MAILBOX_ERRORS = new Set(['login_refused', 'password_missing', 'server_unreachable', 'server_error', 'bad_config']);

/** The named error a failed listing printed on stdout, or null for an older stack that prints none. */
function namedListingError(stdout: string): { error: string; message: string } | null {
  let obj: unknown;
  try {
    obj = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (!isRecord(obj) || typeof obj.error !== 'string') return null;
  return {
    error: MAILBOX_ERRORS.has(obj.error) ? obj.error : 'listing_failed',
    message: typeof obj.message === 'string' ? obj.message : '',
  };
}

/** Email's flags in the stack's `.env`, which `addon.sh` writes. */
export async function readEmailFlags(files: StackFiles): Promise<{ enabled: boolean; drafts: boolean }> {
  const env = await readStackEnv(files, 'stack', '.env');
  return { enabled: flagOn(env.EMAIL_ENABLED), drafts: flagOn(env.EMAIL_DRAFTS_ENABLED) };
}

/* Checks on what the renderer sends, before anything reaches a script. */

const SECURITIES: readonly EmailSecurity[] = ['tls', 'starttls', 'plain'];

export function emailAccountInput(input: unknown): EmailAccountInput {
  const i = (input ?? {}) as Record<string, unknown>;
  if (!isEmailSlug(i.slug)) throw new Error('Use lowercase letters, numbers and dashes for the name.');
  const host = typeof i.host === 'string' ? i.host.trim() : '';
  if (!host) throw new Error('Enter the mail server’s address.');
  if (typeof i.port !== 'number' || !Number.isInteger(i.port) || i.port < 1 || i.port > 65535) {
    throw new Error('The port must be a number from 1 to 65535.');
  }
  if (typeof i.security !== 'string' || !SECURITIES.includes(i.security as EmailSecurity)) {
    throw new Error('Security must be tls, starttls or plain.');
  }
  const security = i.security as EmailSecurity;
  if (security === 'plain' && !plainAllowed(host)) {
    throw new Error('An unencrypted connection is allowed only to localhost, 127.0.0.1 or host.docker.internal.');
  }
  const user = typeof i.user === 'string' ? i.user.trim() : '';
  if (!user) throw new Error('Enter the user name.');
  const address = typeof i.address === 'string' ? i.address.trim() : '';
  if (!address) throw new Error('Enter the email address.');
  let password: string | null;
  if (i.password === null) password = null;
  else if (typeof i.password === 'string') {
    if (i.password === '') throw new Error('Enter the password.');
    if (/[\r\n]/.test(i.password)) throw new Error('The password can’t contain a line break.');
    password = i.password;
  } else {
    throw new Error('The password must be text, or null to keep the stored one.');
  }
  return { slug: i.slug, host, port: i.port, security, user, address, password };
}

export function emailSettingsInput(input: unknown): EmailSettingsInput {
  const i = (input ?? {}) as Record<string, unknown>;
  const since = typeof i.since === 'string' ? i.since : '';
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(since) ? new Date(`${since}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== since) {
    throw new Error('Enter the start date as YYYY-MM-DD.');
  }
  if (typeof i.attachments !== 'boolean') throw new Error('Say whether to include attachment text.');
  if (typeof i.drafts !== 'boolean') throw new Error('Say whether drafts are on.');
  return { since, attachments: i.attachments, drafts: i.drafts };
}

export interface EmailServiceDeps {
  paths(): { root: string; dataRoot: string };
  /** `addon.sh <args>` with stdin JSON; no phase lines expected (`configure`, `run`, `list --json`). */
  plain(args: string[], options?: { input?: Record<string, unknown>; timeoutMs?: number }): Promise<PlainOutcome>;
  run(
    script: 'addon.sh',
    args: string[],
    options?: { onLine?: (l: AddonScriptLine) => void; timeoutMs?: number }
  ): Promise<AddonScriptOutcome>;
  /** The `email-indexer` compose log with timestamps, or null when it can't be read. */
  indexerLog(): Promise<string | null>;
  restartIndexer(): Promise<void>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  now(): Date;
  /** Counts, codes and outcomes only. */
  log(message: string, data: Record<string, unknown>): void;
}

export interface EmailService {
  overview(): Promise<EmailOverview>;
  refresh(): Promise<EmailOverview>;
  saveAccount(input: EmailAccountInput): Promise<AddonScriptResult>;
  listMailboxes(slug: string): Promise<EmailMailboxesResult>;
  setMailboxes(slug: string, mailboxes: string[]): Promise<AddonScriptResult>;
  /** Cancel after a refused login: removes the account only if no mailboxes were ever saved. */
  removeNewAccount(slug: string): Promise<void>;
  removeAccount(slug: string): Promise<AddonScriptResult>;
  setSettings(input: EmailSettingsInput): Promise<AddonScriptResult>;
  /** `addon.sh enable email --json`, under the caller's lock. */
  enable(options?: { onLine?: (l: AddonScriptLine) => void }): Promise<AddonScriptOutcome>;
  onChange(cb: (o: EmailOverview) => void): () => void;
}

interface StoredAccount {
  slug: string;
  host: string;
  port: number;
  security: EmailSecurity;
  user: string;
  address: string;
  mailboxes: string[];
  passwordSet: boolean;
}

interface StoredEmail {
  since: string | null;
  attachments: boolean;
  accounts: StoredAccount[];
}

const EMPTY_LOG: IndexerLog = { lastPass: null, skipped: {}, passEnds: [], latestAt: null };

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function mailboxNames(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((n): n is string => typeof n === 'string' && n !== '');
  if (typeof v === 'string') return v.split(',').map((n) => n.trim()).filter(Boolean);
  return [];
}

/** The `email` entry of `addon.sh list --json`; null when it isn't there or doesn't parse. */
function parseList(stdout: string): StoredEmail | null {
  const entry = findListEntry(stdout, 'email');
  if (!entry) return null;
  const settings = isRecord(entry.settings) ? entry.settings : {};
  const instances = isRecord(entry.instances) ? entry.instances : {};
  const accounts: StoredAccount[] = [];
  for (const [slug, raw] of Object.entries(instances)) {
    if (!isRecord(raw) || !isEmailSlug(slug)) continue;
    const security = SECURITIES.includes(raw.security as EmailSecurity) ? (raw.security as EmailSecurity) : 'tls';
    const port = Number(raw.port);
    accounts.push({
      slug,
      host: str(raw.host),
      port: Number.isInteger(port) ? port : 993,
      security,
      user: str(raw.user),
      address: str(raw.address),
      mailboxes: mailboxNames(raw.mailboxes),
      passwordSet: isRecord(raw.password) && raw.password.set === true,
    });
  }
  const since = typeof settings.since === 'string' && settings.since ? settings.since : null;
  return { since, attachments: settings.attachments === true, accounts };
}

/** The last stderr line that starts `error: `, prefix removed; the stack prints a synopsis after some. */
const errorLine = (outcome: PlainOutcome): string | null => {
  const line = outcome.stderrTail.map((l) => l.trim()).filter((l) => l.startsWith('error: ')).at(-1);
  return line === undefined ? null : line.slice('error: '.length);
};

export function createEmailService(deps: EmailServiceDeps): EmailService {
  let stored: StoredEmail = { since: null, attachments: false, accounts: [] };
  let indexer: IndexerLog = EMPTY_LOG;
  /** The last `run email status` that parsed, or null on a stack without the command or while Email is off. */
  let status: EmailStatus | null = null;
  let readError: string | null = null;
  /** Boundary's last change to each account, by slug. Memory only: a restart of Boundary forgets it. */
  const changes = new Map<string, AccountChange>();
  const listeners = new Set<(o: EmailOverview) => void>();

  const files = () => stackFilesAt(deps.paths().root);

  const overview = async (): Promise<EmailOverview> => {
    const flags = await readEmailFlags(files());
    const available = await emailAvailable(files());
    const accounts = stored.accounts.map((a): EmailAccount => {
      const health = accountState(a.slug, a.host, changes.get(a.slug) ?? null, indexer, status);
      return { ...a, ...health };
    });
    const pass = status
      ? status.lastIndexed === null
        ? null
        : { at: status.lastIndexed, inScope: status.messages }
      : indexer.lastPass;
    // Owed: an account Boundary changed is still waiting for a pass that started after the change.
    const passOwed = flags.enabled && accounts.some((a) => changes.has(a.slug) && a.state === 'waiting');
    return {
      available,
      enabled: flags.enabled,
      drafts: flags.drafts,
      since: stored.since,
      attachments: stored.attachments,
      accounts,
      lastPass: pass ? { at: pass.at, inScope: pass.inScope } : null,
      passOwed,
      readError,
    };
  };

  async function emit(): Promise<void> {
    const o = await overview();
    for (const cb of listeners) cb(o);
  }

  const readStored = async (): Promise<StoredEmail | null> => {
    const outcome = await deps.plain(['list', '--json'], { timeoutMs: LIST_TIMEOUT_MS });
    if (outcome.code !== 0) {
      readError = `addon.sh list exited with code ${outcome.code}`;
      return null;
    }
    const parsed = parseList(outcome.stdout);
    if (!parsed) {
      readError = 'addon.sh list printed no email entry';
      return null;
    }
    readError = null;
    return parsed;
  };

  /** `run email status`; on a failure, the last one read stays, and the log alone covers what it can't. */
  const readStatus = async (): Promise<EmailStatus | null> => {
    const outcome = await deps.plain(['run', 'email', 'status'], { timeoutMs: STATUS_TIMEOUT_MS });
    const parsed = outcome.code === 0 ? parseEmailStatus(outcome.stdout) : null;
    if (parsed === null) {
      deps.log('status', { code: outcome.code, error: emailStatusError(outcome.stdout) ?? 'unparsed' });
      return status;
    }
    return parsed;
  };

  const refresh = async (): Promise<EmailOverview> => {
    const parsed = await readStored();
    if (parsed) stored = parsed;
    // A failed read keeps what was known; only a successful one replaces it.
    if (parsed) {
      if ((await readEmailFlags(files())).enabled) {
        // The log first: status read after it is at least as new as the passes the log shows.
        const text = await deps.indexerLog().catch((): null => null);
        if (text !== null) indexer = parseIndexerLog(text);
        status = (await emailStatusAvailable(files())) ? await readStatus() : null;
      } else {
        indexer = EMPTY_LOG;
        status = null;
      }
    }
    const o = await overview();
    deps.log('refresh', {
      read: parsed !== null,
      accounts: o.accounts.length,
      enabled: o.enabled,
      passOwed: o.passOwed,
      indexed: o.accounts.filter((a) => a.state === 'indexed').length,
      source: status ? 'status' : 'log',
    });
    await emit();
    return o;
  };

  /** Writes through `configure` and maps its exit codes to named failures. */
  const configure = async (
    what: string,
    args: string[],
    input?: Record<string, unknown>
  ): Promise<AddonScriptResult> => {
    const outcome = await deps.plain(['configure', 'email', ...args], { input, timeoutMs: CONFIGURE_TIMEOUT_MS });
    deps.log(what, { code: outcome.code });
    if (outcome.code === 0) return { ok: true };
    const line = errorLine(outcome);
    // The lock conflict prints only to stderr (addon.sh lines 323 and 330 at v0.3.13): a running change, or a stale lock file.
    if (outcome.code === 1 && line !== null && /another add-on change is running|is not a lock symlink/.test(line)) {
      return { ok: false, error: 'busy', message: BUSY_MESSAGE };
    }
    if (outcome.code === 2) return { ok: false, error: 'bad_input', message: line ?? 'The stack refused the input.' };
    return { ok: false, error: 'command_failed', message: line ?? `addon.sh configure exited with code ${outcome.code}` };
  };

  const enabledNow = async (): Promise<boolean> => (await readEmailFlags(files())).enabled;

  const touch = async (slugs: string[]): Promise<void> => {
    const at = deps.now().toISOString();
    // While Email is off, email-indexer is stopped, so the next pass starts after this change.
    const startedAfter = (await enabledNow()) ? null : '';
    for (const s of slugs) changes.set(s, { at, startedAfter });
    await emit();
  };

  /** Drops an account Boundary removed, so the overview it emits no longer lists it. */
  const forget = async (slug: string): Promise<void> => {
    changes.delete(slug);
    stored = { ...stored, accounts: stored.accounts.filter((a) => a.slug !== slug) };
    await emit();
  };

  /**
   * Restarts email-indexer after a stored change. A failure is logged and swallowed: the change
   * is stored, and the indexer applies it on its next pass. Once the restart is done, the old
   * process has finished its pass and exited, so every pass line after the log's latest line
   * comes from a pass that started after the changes made so far.
   */
  const restartIndexer = async (): Promise<void> => {
    try {
      await deps.restartIndexer();
    } catch {
      deps.log('restart-indexer', { ok: false });
      return;
    }
    const text = await deps.indexerLog().catch((): null => null);
    if (text === null) return;
    const mark = parseIndexerLog(text).latestAt ?? '';
    for (const change of changes.values()) {
      if (change.startedAfter === null) change.startedAfter = mark;
    }
  };

  const enableUnlocked = async (options: { onLine?: (l: AddonScriptLine) => void } = {}): Promise<AddonScriptOutcome> => {
    return enableAddon(deps, 'email', { onLine: options.onLine });
  };

  return {
    overview,
    refresh,

    saveAccount: (input) =>
      deps.exclusive(async () => {
        const stdin: Record<string, unknown> = {
          host: input.host,
          port: input.port,
          security: input.security,
          user: input.user,
          address: input.address,
        };
        if (input.password !== null) stdin.password = input.password;
        const result = await configure('save-account', ['--instance', input.slug], stdin);
        if (!result.ok) return result;
        await touch([input.slug]);
        // A new password applies from the indexer's next pass; restart so that pass starts now.
        if (input.password !== null && (await enabledNow())) {
          const current = await readStored();
          if (current?.accounts.some((a) => a.slug === input.slug && a.mailboxes.length > 0)) await restartIndexer();
        }
        return result;
      }),

    async listMailboxes(slug) {
      const outcome = await deps.plain(['run', 'email', 'mailboxes', '--instance', slug], { timeoutMs: MAILBOXES_TIMEOUT_MS });
      if (outcome.code === 0) {
        let rows: unknown;
        try {
          rows = JSON.parse(outcome.stdout);
        } catch {
          rows = null;
        }
        if (!Array.isArray(rows)) {
          deps.log('mailboxes', { code: 0, count: 0, parsed: false });
          return { ok: false, error: 'listing_failed', message: 'addon.sh run printed no mailbox list' };
        }
        const mailboxes: EmailMailbox[] = [];
        for (const r of rows) {
          if (!isRecord(r) || typeof r.mailbox !== 'string' || !r.mailbox) continue;
          const use = Array.isArray(r.special_use)
            ? r.special_use.filter((u): u is string => typeof u === 'string')
            : typeof r.special_use === 'string' && r.special_use
              ? [r.special_use]
              : [];
          mailboxes.push({
            name: r.mailbox,
            messages: typeof r.messages === 'number' ? r.messages : null,
            specialUse: use,
          });
        }
        deps.log('mailboxes', { code: 0, count: mailboxes.length, parsed: true });
        return { ok: true, mailboxes };
      }
      const named = namedListingError(outcome.stdout);
      if (named) {
        deps.log('mailboxes', { code: outcome.code, error: named.error });
        return { ok: false, error: named.error, message: named.message || `addon.sh run exited with code ${outcome.code}` };
      }
      // Older stacks print no name: match the `mail-index:` line's wording.
      const line = outcome.stderrTail.filter((l) => /^(mail-index|email-addon):/.test(l.trim())).at(-1);
      const message =
        (line ? line.trim().replace(/^(mail-index|email-addon):\s*/, '') : '') ||
        (outcome.code === 2 ? (errorLine(outcome) ?? '') : '');
      let error = 'listing_failed';
      if (message.includes('the server rejected the user name or password')) error = 'login_refused';
      else if (message.includes("can't connect to")) error = 'server_unreachable';
      deps.log('mailboxes', { code: outcome.code, error });
      return { ok: false, error, message: message || `addon.sh run exited with code ${outcome.code}` };
    },

    setMailboxes: (slug, mailboxes) =>
      deps.exclusive(async () => {
        const result = await configure('set-mailboxes', ['--instance', slug], { mailboxes });
        if (!result.ok) return result;
        await touch([slug]);
        if (await enabledNow()) await restartIndexer();
        return result;
      }),

    removeNewAccount: (slug) =>
      deps.exclusive(async () => {
        const current = await readStored();
        const account = current?.accounts.find((a) => a.slug === slug);
        if (!account || account.mailboxes.length > 0) {
          deps.log('remove-new', { removed: false });
          return;
        }
        const result = await configure('remove-new', ['--instance', slug, '--remove']);
        if (result.ok) await forget(slug);
      }),

    removeAccount: (slug) =>
      deps.exclusive(async () => {
        const result = await configure('remove-account', ['--instance', slug, '--remove']);
        if (!result.ok) return result;
        await forget(slug);
        if (await enabledNow()) await restartIndexer();
        return result;
      }),

    setSettings: (input) =>
      deps.exclusive(async () => {
        const before = await readStored();
        const wasDrafts = (await readEmailFlags(files())).drafts;
        const result = await configure('settings', [], {
          since: input.since,
          bodies: true,
          attachments: input.attachments,
          drafts: input.drafts,
        });
        if (!result.ok) return result;
        // Drafts don't change what the indexer reads, so only the window and attachments mark the accounts.
        const indexChanged = !before || before.since !== input.since || before.attachments !== input.attachments;
        if (indexChanged) await touch((before?.accounts ?? stored.accounts).map((a) => a.slug));
        if (await enabledNow()) {
          if (wasDrafts !== input.drafts) {
            const enabled = await enableUnlocked();
            if (enabled.kind !== 'done') return scriptFailure(enabled);
          }
          // `enable` doesn't recreate email-indexer for a settings.env change.
          if (indexChanged) await restartIndexer();
        }
        return result;
      }),

    enable: (options) => enableUnlocked(options),

    onChange(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}
