import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BitwardenAccount } from '../../../../../shared/types/addons';
import type { LoginSaveNote } from '../../../../../shared/types/loginSaves';
import type { SaveLoginInput, SaveLoginResult } from '../../../addons/bitwardenAddon';
import {
  LOGIN_CREATED_TIMEOUT_MS,
  LOGIN_SAVE_MAX_AGE_MS,
  LoginSaves,
  type CreateLoginRequest,
  type LoginSavesState,
} from '../loginSaves';

// `vault.sh save-login` as scripts/vault.sh and broker/bwcli.py (save_login, _existing_login) have
// it at stack v0.3.25: the first item in the listing with the username and origin is the match;
// without --replace it answers already_saved with that item's handle, with it that item gets the
// new password and `created` is false. `errors` are answered first, one per run; `lost` saves and
// then answers unavailable, as when the broker's reply never arrives.

const ORIGIN = 'https://new.example.com';
const WHO = 'sam@example.com';
const HANDLE = 'vault_0123456789ab';

interface Item {
  handle: string;
  password: string;
}

let items: Item[];
/** One per run: an error, `lost`, or null to answer normally. */
let errors: Array<string | null>;
let localPassword: string;
/** The store's disk is full. */
let full: boolean;
let runs: SaveLoginInput[];
let accounts: BitwardenAccount[];
let stored: LoginSavesState;
let logs: unknown[];
let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
let onChange: ReturnType<typeof vi.fn<(notes: LoginSaveNote[]) => void>>;
let saves: LoginSaves;

const account = (slug: string, extra: Partial<BitwardenAccount> = {}): BitwardenAccount => ({
  slug,
  mode: 'cloud',
  scope: 'folder:Agent',
  unlock: 'manual',
  state: 'unlocked',
  error: null,
  retryAfter: null,
  file: null,
  canDisconnect: true,
  ...extra,
});

function save(input: SaveLoginInput): SaveLoginResult {
  const existing = items[0];
  if (existing && !input.replace) return { ok: false, error: 'already_saved', handle: existing.handle };
  if (existing) {
    existing.password = localPassword;
    return { ok: true, handle: existing.handle, created: false };
  }
  const handle = `bwbroker:${input.account}/item-${runs.length}`;
  items.push({ handle, password: localPassword });
  return { ok: true, handle, created: true };
}

const open = () =>
  new LoginSaves({
    // Through JSON, as the store does it.
    load: () => JSON.parse(JSON.stringify(stored)) as LoginSavesState,
    save: (state) => {
      if (full) throw new Error('ENOSPC');
      stored = JSON.parse(JSON.stringify(state)) as LoginSavesState;
    },
    bitwarden: {
      accounts: async () => accounts,
      saveLogin: async (input) => {
        runs.push(input);
        const error = errors.shift();
        if (error === 'lost') save(input);
        if (error) return { ok: false, error: error === 'lost' ? 'unavailable' : error, handle: null };
        return save(input);
      },
      refresh,
    },
    onChange,
    log: (message, data) => logs.push([message, data]),
  });

const request = (extra: Partial<CreateLoginRequest> = {}): CreateLoginRequest => ({
  sessionId: 'runtime-1',
  storedId: 'stored-1',
  origin: ORIGIN,
  identifier: WHO,
  site: 'new.example.com',
  regenerate: false,
  ...extra,
});

const event = (extra: Record<string, unknown> = {}) => ({
  session_id: 'runtime-1',
  profile: 'default',
  handle: HANDLE,
  origin: ORIGIN,
  identifier: WHO,
  regenerated: false,
  ...extra,
});

function approve(slug: string | null = 'personal', extra: Partial<CreateLoginRequest> = {}): void {
  saves.choose(request(extra), { account: slug, chat: null }).sent();
}

async function created(extra: Record<string, unknown> = {}): Promise<void> {
  saves.loginCreated(event(extra));
  await saves.settled();
}

const state = () => saves.notes().map((note) => note.state);

beforeEach(() => {
  vi.useFakeTimers();
  items = [];
  errors = [];
  full = false;
  runs = [];
  logs = [];
  localPassword = 'first';
  accounts = [account('personal'), account('work', { unlock: 'stored' })];
  stored = { records: [], items: [], last: null };
  refresh = vi.fn(async () => undefined);
  onChange = vi.fn<(notes: LoginSaveNote[]) => void>();
  saves = open();
});

afterEach(() => vi.useRealTimers());

describe('matching the event to the approved card', () => {
  it('saves with the values of the event, to the chosen account', async () => {
    approve('work');
    expect(saves.notes()).toEqual([]);
    await created({ profile: 'researcher' });
    expect(runs).toEqual([
      { account: 'work', handle: HANDLE, profile: 'researcher', origin: ORIGIN, identifier: WHO, replace: false },
    ]);
    expect(saves.notes()).toEqual([
      expect.objectContaining({ state: 'saved', account: 'work', site: 'new.example.com', chats: ['runtime-1', 'stored-1'] }),
    ]);
  });

  it.each([
    ['session', { session_id: 'runtime-2' }],
    ['origin', { origin: 'https://evil.example.com' }],
    ['identifier', { identifier: 'other@example.com' }],
    ['regenerated', { regenerated: true }],
    ['handle', { handle: 'bwbroker:personal/1' }],
    ['profile', { profile: '' }],
  ])('saves nothing when the %s differs', async (_what, extra) => {
    approve();
    await created(extra);
    expect(runs).toEqual([]);
  });

  it('saves nothing for a payload that is missing, or a login with no approved card', async () => {
    saves.loginCreated(undefined);
    await created();
    approve(null);
    await created();
    expect(runs).toEqual([]);
    expect(saves.notes()).toEqual([]);
  });

  it('uses an approval once, though the event is replayed', async () => {
    approve();
    await created();
    await created();
    expect(runs).toHaveLength(1);
  });

  it('follows the newest card: turning the choice off drops an earlier one', async () => {
    approve();
    approve(null);
    await created();
    expect(runs).toEqual([]);
  });

  it('forgets a choice whose answer was not sent', async () => {
    saves.choose(request(), { account: 'personal', chat: null }).undo();
    await created();
    expect(runs).toEqual([]);
    expect(await saves.options(request())).toMatchObject({ on: false });
  });

  it('matches an event that arrives before the answer is known to be sent', async () => {
    const choice = saves.choose(request(), { account: 'personal', chat: 'stored-9' });
    saves.loginCreated(event());
    choice.sent();
    await saves.settled();
    await vi.advanceTimersByTimeAsync(LOGIN_CREATED_TIMEOUT_MS);
    expect(state()).toEqual(['saved']);
    expect(saves.notes()[0]?.chats).toContain('stored-9');
  });

  it('says so when Hermes never reports the login, and ignores a late event', async () => {
    approve();
    await vi.advanceTimersByTimeAsync(LOGIN_CREATED_TIMEOUT_MS);
    expect(state()).toEqual(['unheard']);
    await created();
    saves.retry(saves.notes()[0]!.id);
    await saves.settled();
    expect(runs).toEqual([]);
  });

  it('refuses an account name that is not one', async () => {
    approve('--replace');
    await created();
    expect(runs).toEqual([]);
  });
});

describe('errors', () => {
  it.each([
    ['account_locked', 'locked'],
    ['command_failed', 'unreachable'],
    ['no_result', 'unconfirmed'],
    ['unknown_handle', 'changed'],
    ['login_changed', 'changed'],
    ['not_found', 'no-account'],
    ['bad_input', 'failed'],
    ['bad_slug', 'failed'],
  ])('shows %s as %s after one run', async (error, shown) => {
    errors = [error];
    approve();
    await created();
    expect(runs).toHaveLength(1);
    expect(state()).toEqual([shown]);
  });

  it('starts a stopped broker once and saves again', async () => {
    errors = ['broker_down'];
    approve();
    await created();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(state()).toEqual(['saved']);

    errors = ['broker_down', 'broker_down'];
    items = [];
    approve('personal', { identifier: 'two@example.com' });
    await created({ identifier: 'two@example.com' });
    expect(state()).toEqual(['saved', 'unreachable']);
  });

  it('runs once more on unavailable, and counts already_saved then as saved', async () => {
    errors = ['lost'];
    approve();
    await created();
    expect(runs).toHaveLength(2);
    expect(state()).toEqual(['saved']);
  });

  it.each([
    ['account_locked', 'locked'],
    ['broker_down', 'unreachable'],
  ])('says it may be there already when %s follows an unanswered run', async (error, shown) => {
    errors = ['lost', error];
    approve();
    await created();
    expect(saves.notes()[0]).toMatchObject({ state: shown, held: 'maybe' });
  });

  it('stops after the second unavailable, and Try again still counts already_saved as saved', async () => {
    errors = ['lost', 'unavailable'];
    approve();
    await created();
    expect(runs).toHaveLength(2);
    expect(state()).toEqual(['unconfirmed']);
    saves.retry(saves.notes()[0]!.id);
    await saves.settled();
    expect(state()).toEqual(['saved']);
  });

  it('offers Unlock only for an account the person unlocks, and not again right after unlocking', async () => {
    errors = ['account_locked'];
    approve('work');
    await created();
    expect(state()).toEqual(['account-failed']);

    errors = ['account_locked', 'account_locked'];
    approve();
    await created();
    const locked = saves.notes()[0]!;
    expect(locked.state).toBe('locked');
    saves.retry(locked.id, true);
    await saves.settled();
    expect(state()).toEqual(['account-failed']);
    saves.retry(locked.id);
    await saves.settled();
    expect(state()).toEqual(['saved']);
  });

  it('does not retry an ended or finished save', async () => {
    errors = ['login_changed'];
    approve();
    await created();
    saves.retry(saves.notes()[0]!.id);
    await saves.settled();
    expect(runs).toHaveLength(1);
  });
});

describe('a login the person already had', () => {
  it('is left alone on the first save', async () => {
    items = [{ handle: 'bwbroker:personal/theirs', password: 'theirs' }];
    approve();
    await created();
    expect(state()).toEqual(['already']);
    expect(items).toEqual([{ handle: 'bwbroker:personal/theirs', password: 'theirs' }]);
  });

  it('is left alone after a regenerate', async () => {
    items = [{ handle: 'bwbroker:personal/theirs', password: 'theirs' }];
    approve();
    await created();
    localPassword = 'second';
    approve('personal', { regenerate: true });
    await created({ regenerated: true });
    expect(runs.some((run) => run.replace)).toBe(false);
    expect(state()).toEqual(['already']);
    expect(items[0]?.password).toBe('theirs');
  });

  it('is left alone when it is listed before the one Boundary made', async () => {
    approve();
    await created();
    items.unshift({ handle: 'bwbroker:personal/theirs', password: 'theirs' });
    localPassword = 'second';
    approve('personal', { regenerate: true });
    await created({ regenerated: true });
    expect(runs.some((run) => run.replace)).toBe(false);
    expect(items.map((item) => item.password)).toEqual(['theirs', 'first']);
  });

  it('is left alone after an unanswered save, which proves nothing about who made it', async () => {
    errors = ['unavailable'];
    items = [{ handle: 'bwbroker:personal/theirs', password: 'theirs' }];
    approve();
    await created();
    approve('personal', { regenerate: true });
    errors = ['unavailable'];
    await created({ regenerated: true });
    expect(runs.some((run) => run.replace)).toBe(false);
    expect(state()).toEqual(['already']);
    expect(items[0]?.password).toBe('theirs');
  });
});

describe('a regenerated password', () => {
  const regenerate = async () => {
    localPassword = 'second';
    approve('personal', { regenerate: true });
    await created({ regenerated: true });
  };

  it('replaces the item Boundary created, after a run that names it', async () => {
    approve();
    await created();
    await regenerate();
    expect(runs.map((run) => run.replace)).toEqual([false, false, true]);
    expect(items).toEqual([{ handle: 'bwbroker:personal/item-1', password: 'second' }]);
    expect(state()).toEqual(['saved']);
  });

  it('still knows its item after a restart, under a new session id', async () => {
    approve();
    await created();
    saves = open();
    localPassword = 'second';
    const again = { sessionId: 'runtime-7', regenerate: true };
    expect(await saves.options(request(again))).toMatchObject({ on: true, account: 'personal', savedTo: 'personal' });
    approve('personal', again);
    await created({ session_id: 'runtime-7', regenerated: true });
    expect(items).toEqual([{ handle: 'bwbroker:personal/item-1', password: 'second' }]);
  });

  it('does not replace an item made from another local login', async () => {
    approve();
    await created();
    approve();
    await created({ handle: 'vault_ffffffffffff' });
    expect(runs.some((run) => run.replace)).toBe(false);
    expect(state()).toEqual(['already']);
  });

  it('runs the replace once more on unavailable', async () => {
    approve();
    await created();
    localPassword = 'second';
    const real = runs.length;
    approve('personal', { regenerate: true });
    // The plain run answers; the replace is the one that goes unanswered.
    errors = [null, 'lost'];
    await created({ regenerated: true });
    expect(runs.slice(real).map((run) => run.replace)).toEqual([false, true, true]);
    expect(state()).toEqual(['saved']);
  });

  it('does not report a save when another item was replaced', async () => {
    approve();
    await created();
    const push = runs.push.bind(runs);
    runs.push = (...added) => {
      if (added[0]?.replace) items.unshift({ handle: 'bwbroker:personal/theirs', password: 'theirs' });
      return push(...added);
    };
    await regenerate();
    expect(state()).toEqual(['other-replaced']);
    saves.retry(saves.notes()[0]!.id);
    await saves.settled();
    expect(state()).toEqual(['other-replaced']);
  });

  it.each(['account_locked', 'command_failed', 'login_changed'])('says the older password is still there on %s', async (error) => {
    approve();
    await created();
    errors = [error];
    await regenerate();
    expect(saves.notes()[0]).toMatchObject({ held: 'old' });
  });

  it('says so too when the first save was never confirmed as Boundary’s own', async () => {
    errors = ['lost'];
    approve();
    await created();
    errors = ['account_locked'];
    await regenerate();
    expect(saves.notes()[0]).toMatchObject({ state: 'locked', held: 'old' });
  });

  it('doesn’t claim it was left alone when an unanswered run may have saved it', async () => {
    approve(null);
    await created();
    errors = ['lost'];
    await regenerate();
    expect(items[0]?.password).toBe('second');
    expect(state()).toEqual(['unconfirmed']);
  });
});

describe('saves that wait behind another', () => {
  const two = { identifier: 'two@example.com' };

  it('are dropped when a newer card turns the choice off', async () => {
    approve('personal', two);
    approve();
    saves.loginCreated(event(two));
    saves.loginCreated(event());
    approve(null, { regenerate: true });
    await saves.settled();
    expect(runs.map((run) => run.identifier)).toEqual(['two@example.com']);
  });

  it('can be tried again when that card’s answer wasn’t sent', async () => {
    approve('personal', two);
    approve();
    saves.loginCreated(event(two));
    saves.loginCreated(event());
    const choice = saves.choose(request({ regenerate: true }), { account: null, chat: null });
    await saves.settled();
    choice.undo();
    expect(state()).toEqual(['saved', 'unreachable']);
  });

  it('are known never to have run after a restart', async () => {
    approve('personal', two);
    approve();
    saves.loginCreated(event(two));
    saves.loginCreated(event());
    await Promise.resolve();
    await Promise.resolve();
    const before = open();
    await saves.settled();
    expect(before.notes().map(({ state: s, held }) => [s, held])).toEqual([
      ['unconfirmed', 'maybe'],
      ['unreachable', null],
    ]);
  });
});

it('keeps answering and saving when the store can’t be written', async () => {
  full = true;
  approve();
  await created();
  expect(state()).toEqual(['saved']);
  approve('personal', { identifier: 'two@example.com' });
  items = [];
  await created({ identifier: 'two@example.com' });
  expect(state()).toEqual(['saved', 'saved']);
  expect(JSON.stringify(logs)).toContain('not stored');
});

describe('what the card offers', () => {
  it('is nothing without an account', async () => {
    accounts = [];
    expect(await saves.options(request())).toBeNull();
  });

  it('starts off, then follows the last card that was approved', async () => {
    accounts = [account('personal', { state: 'locked' }), account('work')];
    expect(await saves.options(request())).toEqual({
      accounts: [
        { slug: 'personal', locked: true },
        { slug: 'work', locked: false },
      ],
      on: false,
      account: 'personal',
      savedTo: null,
    });
    approve('work');
    saves = open();
    const other = request({ origin: 'https://two.example.com' });
    expect(await saves.options(other)).toMatchObject({ on: true, account: 'work' });
    approve(null);
    expect(await saves.options(other)).toMatchObject({ on: false, account: 'work' });
    approve('work');
    accounts = [account('personal')];
    expect(await saves.options(other)).toMatchObject({ on: false, account: 'personal' });
  });

  it('carries this login’s own choice to its regenerate card, and starts off without one', async () => {
    approve('work');
    approve('personal', { identifier: 'two@example.com' });
    expect(await saves.options(request({ regenerate: true }))).toMatchObject({ on: true, account: 'work' });
    expect(await saves.options(request({ regenerate: true, identifier: 'three@example.com' }))).toMatchObject({ on: false });
  });

  it('keeps naming the account with the old password after the choice is turned off', async () => {
    approve();
    await created();
    approve(null, { regenerate: true });
    await created({ regenerated: true });
    expect(runs).toHaveLength(1);
    expect(saves.notes()).toEqual([]);
    expect(await saves.options(request({ regenerate: true }))).toMatchObject({ on: false, savedTo: 'personal' });
  });
});

describe('across a restart', () => {
  it('turns a card nobody heard back about into a note with nothing to retry', () => {
    approve();
    saves = open();
    expect(state()).toEqual(['unheard']);
  });

  it('offers a save that was running again, and drops the saved ones', async () => {
    approve();
    await created();
    saves = open();
    expect(saves.notes()).toEqual([]);

    approve('personal', { identifier: 'two@example.com' });
    saves.loginCreated(event({ identifier: 'two@example.com' }));
    await Promise.resolve(); // The script starts.
    const before = open();
    await saves.settled();
    expect(before.notes().map((note) => note.state)).toEqual(['unconfirmed']);
  });

  it('keeps an unfinished save’s note until it is dismissed, or for 30 days', async () => {
    errors = ['account_locked'];
    approve();
    await created();
    saves = open();
    expect(state()).toEqual(['locked']);
    vi.setSystemTime(Date.now() + LOGIN_SAVE_MAX_AGE_MS + 1);
    expect(open().notes()).toEqual([]);

    vi.setSystemTime(Date.now() - LOGIN_SAVE_MAX_AGE_MS);
    saves.dismiss(saves.notes()[0]!.id);
    expect(open().notes()).toEqual([]);
  });
});

it('logs no site, username, account or handle', async () => {
  errors = ['unavailable', 'account_locked'];
  approve();
  await created();
  saves.retry(saves.notes()[0]!.id);
  await saves.settled();
  approve('personal', { regenerate: true });
  await created({ regenerated: true });
  const text = JSON.stringify(logs);
  expect(logs.length).toBeGreaterThan(3);
  for (const secret of ['example.com', 'sam', 'personal', 'vault_', 'bwbroker', 'runtime-1']) expect(text).not.toContain(secret);
});
