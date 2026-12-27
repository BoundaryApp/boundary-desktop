/** Saving a login the agent created to the person's Bitwarden (change request 0049 R3). */

/** A connected Bitwarden account the new-login card can offer. */
export interface LoginSaveAccount {
  slug: string;
  /** Locked when main last read its state. The save itself gives the real answer. */
  locked: boolean;
}

/** What the new-login card offers for one request. */
export interface LoginSaveOptions {
  /** Never empty. */
  accounts: LoginSaveAccount[];
  /** Whether the choice starts on. */
  on: boolean;
  /** The account the choice starts on, whether or not it is on. */
  account: string;
  /** The account Boundary saved this login to earlier; it keeps the old password if the choice is off. */
  savedTo: string | null;
}

/** The person's choice on the card. Absent from the answer when the card showed no choice. */
export interface LoginSaveChoice {
  /** The account to save to, or null for "don't". */
  account: string | null;
  /** The chat the card was answered in, which may not be the one that asked. */
  chat: string | null;
}

/**
 * How a chosen save stands. `unheard`: Hermes never reported the login, so there is nothing to
 * save. `unconfirmed`: Bitwarden didn't answer and may have the login anyway. `other-replaced`:
 * Bitwarden's items changed during a save, and another item got the new password.
 */
export type LoginSaveState =
  | 'saving'
  | 'saved'
  | 'already'
  | 'other-replaced'
  | 'locked'
  | 'account-failed'
  | 'unreachable'
  | 'unconfirmed'
  | 'changed'
  | 'no-account'
  | 'failed'
  | 'unheard';

/** One save's note above the composer. */
export interface LoginSaveNote {
  id: string;
  /** Ids of the chats that show it. */
  chats: string[];
  site: string;
  account: string;
  state: LoginSaveState;
  /**
   * What the account may hold besides what `state` says: `old`, this login with an older password;
   * `maybe`, a save that Bitwarden never confirmed.
   */
  held: 'old' | 'maybe' | null;
}
