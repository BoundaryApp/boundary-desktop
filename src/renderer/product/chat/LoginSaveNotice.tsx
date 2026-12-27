import React, { useState } from 'react';
import type { LoginSaveNote } from '../../../shared/types/loginSaves';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Button } from '../../components/ui/button';
import { BitwardenUnlockSheet } from '../addons/BitwardenUnlockSheet';

/** What happened, without saying the site has an account: the login is saved before the site accepts it. */
function noteText({ state, site, account, held }: LoginSaveNote): string {
  const login = held === 'old' ? `new password for ${site}` : `login for ${site}`;
  const missing =
    held === 'maybe'
      ? `The ${login} is in the agent vault, and may be in Bitwarden already.`
      : `The ${login} is in the agent vault but not in Bitwarden yet.`;
  const nothing = held ? 'nothing new' : 'nothing';
  const maybe = held === 'maybe' ? ' It may be in Bitwarden already.' : '';
  switch (state) {
    case 'saving':
      return `Saving the login for ${site} to Bitwarden (${account})…`;
    case 'saved':
      return `Saved the login for ${site} to Bitwarden (${account}).`;
    case 'already':
      return `${account} already has a login for ${site} with this username. ${APP_NAME} left it alone, so the new password is only in the agent vault.`;
    case 'other-replaced':
      return `Bitwarden (${account}) changed during the save, and another login for ${site} with this username got the new password. Check that login in Bitwarden.`;
    case 'locked':
      return `${missing} ${account} is locked.`;
    case 'account-failed':
      return `${missing} ${account} couldn’t be opened. Its API key may have stopped working. Check it on Bitwarden’s page in Add-ons.`;
    case 'unreachable':
      return `${missing} ${APP_NAME} couldn’t reach the service that saves it.`;
    case 'unconfirmed':
      return `Bitwarden (${account}) didn’t confirm it saved the ${login}. It may be there already.`;
    case 'changed':
      return maybe
        ? `The ${login} was changed or removed in the agent vault, so the save stopped.${maybe}`
        : `The ${login} was changed or removed in the agent vault, so ${nothing} was saved to Bitwarden.`;
    case 'no-account':
      return `${account} is no longer connected, so ${APP_NAME} couldn’t save the ${login} there.${maybe}`;
    case 'failed':
      return `${APP_NAME} couldn’t save the ${login} to Bitwarden.${maybe}`;
    case 'unheard':
      return `${APP_NAME} didn’t hear that the ${login} was created, so ${nothing} was saved to Bitwarden.`;
  }
}

/** Where a login chosen for Bitwarden on the new-login card ended up, with a way to finish the save. */
export const LoginSaveNotice: React.FC<{
  note: LoginSaveNote;
  onRetry: (unlocked: boolean) => void;
  onDismiss: () => void;
}> = ({ note, onRetry, onDismiss }) => {
  const [unlocking, setUnlocking] = useState(false);
  const canRetry = note.state === 'account-failed' || note.state === 'unreachable' || note.state === 'unconfirmed';
  return (
    <div className="wb-saved-login" role="status">
      <span>{noteText(note)}</span>
      {note.state === 'locked' ? (
        <button type="button" className="wb-saved-login-link" onClick={() => setUnlocking(true)}>
          Unlock
        </button>
      ) : null}
      {canRetry ? (
        <button type="button" className="wb-saved-login-link" onClick={() => onRetry(false)}>
          Try again
        </button>
      ) : null}
      {note.state === 'saving' ? null : (
        <Button type="button" variant="quiet" size="icon-xs" aria-label="Dismiss" onClick={onDismiss}>
          ×
        </Button>
      )}
      <BitwardenUnlockSheet
        slug={unlocking ? note.account : null}
        onClose={() => setUnlocking(false)}
        onUnlocked={() => onRetry(true)}
      />
    </div>
  );
};
