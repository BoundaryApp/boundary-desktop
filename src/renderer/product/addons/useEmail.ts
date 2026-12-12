import { missingSettingsMessage } from '../../../shared/emailAccount';
import type { AddonScriptFailure, EmailAccount, EmailOverview } from '../../../shared/types/addons';
import { createOverviewStore } from './addonPageActions';

// Email's accounts and each account's state from the indexer's last pass, shared by the detail
// page, the store card and the Services rail dot. Main reads `addon.sh list --json` and the
// indexer's log, which carry no password, and broadcasts every change (spec decision 37). The
// page polls while a pass is owed; this store itself does not.

const overview = createOverviewStore<EmailOverview>({
  name: 'email',
  read: () => window.electronAPI.addons.email.overview(),
  refresh: () => window.electronAPI.addons.email.refresh(),
  onChanged: (listener) => window.electronAPI.addons.email.onChanged(listener),
});

/** Reads the accounts and the indexer's log from the stack, then shows them. */
export const refreshEmail = overview.refresh;

export const useEmailOverview = overview.useOverview;

/** Whether any account's login was refused, for the Services dot, the store card and the Installed list. */
export function emailAttention(o: EmailOverview | null): boolean {
  return Boolean(o?.accounts.some((a) => a.state === 'login_refused'));
}

export function useEmailAttention(): boolean {
  return emailAttention(useEmailOverview());
}

/** `HH:MM` in the person's time zone, or an empty string for a time that doesn't parse. */
export function clockTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The row's line for the account's state (decision 37). */
export function rowMessage(a: Pick<EmailAccount, 'state' | 'host' | 'detail' | 'indexedAt' | 'messages'>): string | null {
  switch (a.state) {
    case 'waiting':
      return 'Waiting for the first pass';
    case 'indexed': {
      const at = a.indexedAt ? clockTime(a.indexedAt) : '';
      const line = at ? `Indexed at ${at}` : 'Indexed';
      if (a.messages === null) return line;
      return `${line} · ${a.messages.toLocaleString()} ${a.messages === 1 ? 'message' : 'messages'}`;
    }
    case 'login_refused':
      return 'The server didn’t accept the password.';
    case 'unreachable':
      return `Couldn’t reach ${a.host}, or it stopped answering.`;
    case 'left_out':
      return a.detail ? `Left out: ${a.detail}` : 'Left out';
  }
}

/**
 * What the connect sheet says for each failure (spec, phase 9). `listMailboxes` errors name the
 * host; a configure error that isn't `busy` names the stack's line, since it means a bug.
 */
export function listingErrorText(f: AddonScriptFailure, host: string): string {
  switch (f.error) {
    case 'login_refused':
      return 'The server didn’t accept that address and app password.';
    case 'password_missing':
      return 'No password is stored for this account. Enter it again.';
    case 'server_unreachable':
      return `Couldn’t reach ${host}. Check the server and port.`;
    case 'server_error':
      return `${host} accepted the login but then refused a command or dropped the connection. Try again.`;
    case 'bad_config':
      return f.message ? `The stack refused the account settings: ${f.message}` : 'The stack refused the account settings.';
    case 'listing_failed':
      return `Couldn’t list the mailboxes: ${f.message}`;
    case 'busy':
      return 'Another add-on change is running. Try again in a moment.';
    case 'missing_settings':
      return missingSettingsMessage(f.message);
    default:
      return `Couldn’t save the account (${f.message}).`;
  }
}
