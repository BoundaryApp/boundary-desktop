import { randomUUID } from 'node:crypto';
import type {
  LoginSaveChoice,
  LoginSaveNote,
  LoginSaveOptions,
  LoginSaveState,
} from '../../../../shared/types/loginSaves';
import type { BitwardenAccount } from '../../../../shared/types/addons';
import { errorName } from '../../../../shared/utils/errorText';
import { recordOf } from '../../../../shared/utils/isRecord';
import { textOr } from '../../../../shared/utils/coerce';
import { createSerialQueue } from '../../../../shared/utils/serialQueue';
import type { SaveLoginInput, SaveLoginResult } from '../../addons/bitwardenAddon';

/**
 * Saves a login the agent created to the person's Bitwarden (change request 0049 R3). The person
 * chooses on the `vault.create_login` card; Hermes then reports the stored login with
 * `vault.login_created`, and only an event that matches the approved card starts
 * `vault.sh save-login`. The password never passes through here.
 *
 * Records hold the site, the username, the account and handles, so no log line carries one.
 */

/** Hermes stores the login seconds after the answer; past this the save isn't coming. */
export const LOGIN_CREATED_TIMEOUT_MS = 5 * 60_000;
/** How long a record, its note and the item it created are kept. */
export const LOGIN_SAVE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/** `waiting`: approved, not reported yet. `off`: chosen off for a login saved earlier. */
type RecordState = LoginSaveState | 'waiting' | 'off';

export interface LoginSaveRecord {
  id: string;
  /** The session id Hermes asked with; the event must carry the same one. */
  sessionId: string;
  chats: string[];
  origin: string;
  identifier: string;
  site: string;
  /** The last card asked for a new password for an existing login. */
  regenerate: boolean;
  account: string;
  state: RecordState;
  /** The note was dismissed. The record stays, for a regenerate. */
  hidden: boolean;
  at: number;
  /** From the event. */
  login: { handle: string; profile: string } | null;
  /** An earlier save of this password went unanswered, so Bitwarden may have it already. */
  unconfirmed: boolean;
  /** The current save's script was started; a save can wait behind another one. */
  begun: boolean;
  /** What the account held of this login before the last card. */
  earlier: LoginSaveNote['held'];
}

/** A Bitwarden item Boundary's own save created: the only kind whose password it may replace. */
export interface CreatedItem {
  /** `bwbroker:<account>/<id>`. */
  item: string;
  account: string;
  /** The local login it was made from. */
  handle: string;
  profile: string;
  at: number;
}

export interface LoginSavesState {
  records: LoginSaveRecord[];
  items: CreatedItem[];
  /** The last choice on a new-login card; null until the first one. */
  last: { account: string; on: boolean } | null;
}

/** The card's request, as parked. */
export interface CreateLoginRequest {
  sessionId: string;
  /** The session's stored id, which outlives a restart. */
  storedId: string;
  origin?: string;
  identifier?: string;
  site?: string;
  regenerate?: boolean;
}

export interface LoginSavesDeps {
  load(): LoginSavesState;
  save(state: LoginSavesState): void;
  bitwarden: {
    accounts(): Promise<BitwardenAccount[]>;
    saveLogin(input: SaveLoginInput): Promise<SaveLoginResult>;
    /** Reads the accounts again, and starts a stopped broker. */
    refresh(): Promise<unknown>;
  };
  onChange(notes: LoginSaveNote[]): void;
  /** Metadata only: never a site, username, account or handle. */
  log(message: string, data: Record<string, unknown>): void;
}

const LOCAL_HANDLE = /^vault_[0-9a-f]{12}$/;
const ACCOUNT = /^[a-z0-9][a-z0-9-]*$/;

const RETRYABLE: readonly RecordState[] = ['locked', 'account-failed', 'unreachable', 'unconfirmed'];

/** The note for an error the stack named. `already_saved` is read before this. */
function stateFor(error: string): LoginSaveState {
  switch (error) {
    case 'account_locked':
      return 'locked';
    case 'broker_down':
    case 'command_failed':
      return 'unreachable';
    case 'unavailable':
    case 'no_result':
      return 'unconfirmed';
    case 'unknown_handle':
    case 'login_changed':
      return 'changed';
    case 'not_found':
      return 'no-account';
    default:
      return 'failed';
  }
}

export class LoginSaves {
  private readonly state: LoginSavesState;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Saves run one at a time. */
  private readonly serial = createSerialQueue();

  constructor(private readonly deps: LoginSavesDeps) {
    const oldest = Date.now() - LOGIN_SAVE_MAX_AGE_MS;
    const { records, items, last } = deps.load();
    this.state = {
      last,
      items: items.filter((item) => item.at > oldest),
      records: records.filter((record) => record.at > oldest).map((record) => ({
        ...record,
        hidden: record.hidden || record.state === 'saved',
        // Boundary closed in between: the event is gone, or a running save's answer is.
        unconfirmed: record.unconfirmed || (record.state === 'saving' && record.begun),
        state:
          record.state === 'waiting'
            ? 'unheard'
            : record.state !== 'saving'
              ? record.state
              : record.begun
                ? 'unconfirmed'
                : 'unreachable',
      })),
    };
    this.write();
  }

  notes(): LoginSaveNote[] {
    const notes: LoginSaveNote[] = [];
    for (const record of this.state.records) {
      const { id, chats, site, account, state, hidden } = record;
      if (!hidden && state !== 'waiting' && state !== 'off') {
        notes.push({ id, chats, site, account, state, held: this.held(record) });
      }
    }
    return notes;
  }

  /** What the card offers for `request`; null when it shows no choice. */
  async options(request: CreateLoginRequest): Promise<LoginSaveOptions | null> {
    const accounts = (await this.deps.bitwarden.accounts()).flatMap(({ slug, state }) =>
      slug ? [{ slug, locked: state === 'locked' }] : []
    );
    const first = accounts[0];
    if (!first) return null;
    const has = (slug: string) => accounts.some((account) => account.slug === slug);
    const earlier = this.recordFor(request);
    // A new password starts from this login's own choice, and off when there is none.
    const from = request.regenerate
      ? earlier && { account: earlier.account, on: earlier.state !== 'off' }
      : this.state.last;
    const known = from && has(from.account);
    return {
      accounts,
      on: Boolean(known && from.on),
      account: known ? from.account : first.slug,
      savedTo:
        (request.regenerate &&
          earlier &&
          (this.itemFor(earlier)?.account ?? (earlier.state === 'saved' ? earlier.account : null))) ||
        null,
    };
  }

  /**
   * Records the choice on an approved card, before Hermes gets the answer, so the event can't
   * arrive first. `undo` drops it when the answer couldn't be sent.
   */
  choose(request: CreateLoginRequest, choice: LoginSaveChoice): { sent(): void; undo(): void } {
    const { origin, identifier } = request;
    const account = choice.account;
    if (!origin || !identifier || (account !== null && !ACCOUNT.test(account))) {
      return { sent: () => undefined, undo: () => undefined };
    }
    const previous = this.recordFor(request);
    if (previous) this.drop(previous);
    let record: LoginSaveRecord | null = null;
    // With the choice off there is nothing to record, except on a login that had an earlier choice.
    if (account !== null || previous) {
      record = {
        id: randomUUID(),
        sessionId: request.sessionId,
        chats: [...new Set([request.sessionId, request.storedId, ...(choice.chat ? [choice.chat] : [])])],
        origin,
        identifier,
        site: request.site ?? origin,
        regenerate: request.regenerate === true,
        account: account ?? previous?.account ?? '',
        state: account === null ? 'off' : 'waiting',
        hidden: false,
        at: Date.now(),
        login: previous?.login ?? null,
        unconfirmed: false,
        begun: false,
        earlier: request.regenerate && previous && (account ?? previous.account) === previous.account ? this.heldAfter(previous) : null,
      };
      this.state.records.push(record);
    }
    this.changed();
    const added = record;
    return {
      sent: () => {
        this.state.last = { account: account ?? this.state.last?.account ?? '', on: account !== null };
        if (added?.state === 'waiting') this.waitForLogin(added);
        this.write();
      },
      undo: () => {
        if (added) this.drop(added);
        if (previous) this.state.records.push(previous);
        if (previous?.state === 'waiting') this.waitForLogin(previous);
        this.changed();
      },
    };
  }

  /** Hermes stored a login: `vault.login_created`'s payload. Saves it when it matches an approved card. */
  loginCreated(payload: unknown): void {
    const event = recordOf(payload);
    const handle = textOr(event.handle, '');
    const profile = textOr(event.profile, '');
    const record = this.state.records.find(
      (r) =>
        r.state === 'waiting' &&
        r.sessionId === event.session_id &&
        r.origin === event.origin &&
        r.identifier === event.identifier &&
        r.regenerate === event.regenerated
    );
    const usable = Boolean(record && profile && LOCAL_HANDLE.test(handle));
    this.deps.log('login created', { matched: usable, regenerated: event.regenerated === true });
    if (!record || !usable) return;
    this.stopTimer(record);
    record.login = { handle, profile };
    this.start(record);
  }

  /** **Try again**, and the save after **Unlock** (`unlocked`). */
  retry(id: string, unlocked = false): void {
    const record = this.state.records.find((r) => r.id === id);
    if (!record?.login || !RETRYABLE.includes(record.state)) return;
    this.start(record, unlocked);
  }

  dismiss(id: string): void {
    const record = this.state.records.find((r) => r.id === id);
    if (!record || record.state === 'saving') return;
    record.hidden = true;
    this.changed();
  }

  /** @internal Resolves once every queued save has ended. */
  settled(): Promise<void> {
    return this.serial(async (): Promise<void> => undefined);
  }

  private start(record: LoginSaveRecord, unlocked = false): void {
    record.state = 'saving';
    record.hidden = false;
    record.begun = false;
    this.changed();
    void this.serial(async () => {
      const started = Date.now();
      let state: LoginSaveState;
      try {
        state = await this.attempt(record);
      } catch {
        state = 'unconfirmed';
      }
      if (state === 'unconfirmed') record.unconfirmed = true;
      if (state === 'locked' && !(await this.canUnlock(record.account, unlocked))) state = 'account-failed';
      record.state = state;
      this.deps.log('save ended', { state, regenerated: record.regenerate, ms: Date.now() - started });
      this.changed();
    });
  }

  private async attempt(record: LoginSaveRecord): Promise<LoginSaveState> {
    if (!record.login) return 'failed';
    let result = await this.save(record, false);
    if (result.ok === false && result.error === 'broker_down') {
      await this.deps.bitwarden.refresh();
      result = await this.save(record, false);
    }
    if (result.ok === false && result.error === 'unavailable') {
      record.unconfirmed = true;
      result = await this.save(record, false);
    }
    if (result.ok === false && result.error === 'already_saved') {
      if (this.createdHere(record, result.handle)) return this.replace(record, result.handle);
      if (!record.unconfirmed) return 'already';
      // After an unanswered first save this is most likely that save.
      if (!record.regenerate) return 'saved';
      // With a new password it is an older item, if one was there that Boundary may not replace.
      // Otherwise the unanswered run may have made it, or set its password.
      return record.earlier === 'old' && !this.ownsItem(record) ? 'already' : 'unconfirmed';
    }
    if (result.ok === false) return stateFor(result.error);
    if (result.created) this.own(record, result.handle);
    return 'saved';
  }

  /**
   * Sets the password of the item Boundary created. The stack replaces the first item in its
   * listing with this site and username, and `already_saved` has just named which one that is.
   */
  private async replace(record: LoginSaveRecord, item: string): Promise<LoginSaveState> {
    let result = await this.save(record, true);
    if (result.ok === false && result.error === 'unavailable') {
      record.unconfirmed = true;
      result = await this.save(record, true);
    }
    if (result.ok === false) return stateFor(result.error);
    if (result.created) this.own(record, result.handle);
    if (result.created || result.handle === item) return 'saved';
    // The listing changed between the two runs. Trying again couldn't undo it.
    this.deps.log('replaced another item', {});
    return 'other-replaced';
  }

  private own({ account, login }: LoginSaveRecord, item: string): void {
    if (login) this.state.items.push({ item, account, ...login, at: Date.now() });
  }

  private ownsItem({ account, login }: LoginSaveRecord): boolean {
    return this.state.items.some(
      (i) => i.account === account && i.handle === login?.handle && i.profile === login.profile
    );
  }

  private held(record: LoginSaveRecord): LoginSaveNote['held'] {
    if (record.unconfirmed) return 'maybe';
    return this.ownsItem(record) ? 'old' : record.earlier;
  }

  /** What `previous`'s account holds of its login once a newer card takes over. */
  private heldAfter(previous: LoginSaveRecord): LoginSaveNote['held'] {
    // An item the person made counts: it doesn't have the new password either.
    if (previous.state === 'saved' || previous.state === 'already') return 'old';
    return previous.state === 'saving' && previous.begun ? 'maybe' : this.held(previous);
  }

  private async save(record: LoginSaveRecord, replace: boolean): Promise<SaveLoginResult> {
    // A newer card took over. The script reads the password when it runs, so it would save the new one.
    if (!this.state.records.includes(record)) return { ok: false, error: 'command_failed', handle: null };
    if (!record.begun) {
      record.begun = true;
      this.write();
    }
    const { account, origin, identifier } = record;
    const { handle, profile } = record.login ?? { handle: '', profile: '' };
    return this.deps.bitwarden.saveLogin({ account, origin, identifier, handle, profile, replace });
  }

  private createdHere(record: LoginSaveRecord, handle: string | null): handle is string {
    const { account, login } = record;
    return (
      handle !== null &&
      this.state.items.some(
        (i) => i.item === handle && i.account === account && i.handle === login?.handle && i.profile === login.profile
      )
    );
  }

  /** The newest item saved from the record's login. */
  private itemFor({ login }: LoginSaveRecord): CreatedItem | undefined {
    return this.state.items.findLast((i) => i.handle === login?.handle && i.profile === login.profile);
  }

  /** Whether the master password could help: an account the person unlocks, not refused just after it. */
  private async canUnlock(account: string, unlocked: boolean): Promise<boolean> {
    if (unlocked) return false;
    try {
      return (await this.deps.bitwarden.accounts()).some((a) => a.slug === account && a.unlock === 'manual');
    } catch {
      return false;
    }
  }

  private recordFor(request: CreateLoginRequest): LoginSaveRecord | undefined {
    return this.state.records.find(
      (r) =>
        r.origin === request.origin &&
        r.identifier === request.identifier &&
        (r.sessionId === request.sessionId || r.chats.includes(request.storedId))
    );
  }

  private waitForLogin(record: LoginSaveRecord): void {
    const timer = setTimeout(() => {
      this.timers.delete(record.id);
      if (record.state !== 'waiting') return;
      record.state = 'unheard';
      this.deps.log('login not reported', { regenerated: record.regenerate });
      this.changed();
    }, LOGIN_CREATED_TIMEOUT_MS);
    timer.unref?.();
    this.timers.set(record.id, timer);
  }

  private stopTimer(record: LoginSaveRecord): void {
    clearTimeout(this.timers.get(record.id));
    this.timers.delete(record.id);
  }

  private drop(record: LoginSaveRecord): void {
    this.stopTimer(record);
    this.state.records = this.state.records.filter((r) => r !== record);
  }

  private changed(): void {
    this.write();
    this.deps.onChange(this.notes());
  }

  /** A full disk must not hold up the card's answer or the saves behind this one. */
  private write(): void {
    try {
      this.deps.save(this.state);
    } catch (error) {
      this.deps.log('not stored', { error: errorName(error) });
    }
  }
}
