import React from 'react';
import type { SignupConnectOutcome } from '../../../shared/types/hermesChat';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Button } from '../../components/ui/button';
import { slotHealthLabel } from '../inference/slotHealthLabel';

/**
 * Where a key from a sign-up run ended up, shown above the composer after Connect. A key that
 * didn't work is kept but isn't the default; Make default appears only for one that works.
 */
export const SignupConnectNotice: React.FC<{
  outcome: SignupConnectOutcome;
  /** Why the last Make default didn't work; the button stays for a retry. */
  makeDefaultError?: string | null;
  onMakeDefault: () => void;
  onDismiss: () => void;
}> = ({ outcome, makeDefaultError = null, onMakeDefault, onDismiss }) => {
  let text: string;
  let canMakeDefault = false;
  if (outcome.ok === false) {
    text = outcome.error;
  } else if (outcome.health === 'reachable') {
    text = `${outcome.displayName} is connected.`;
    canMakeDefault = !outcome.isDefault;
  } else if (outcome.health === 'unknown') {
    text = `${outcome.displayName} is connected. ${APP_NAME} hasn't checked its key yet. Check it on the Inference screen.`;
  } else {
    text = `${outcome.displayName} is connected, but its key didn't work yet (${slotHealthLabel(outcome.health)}). It isn't the default. Check it on the Inference screen.`;
  }
  return (
    <div className="wb-saved-login" role="status">
      <span>
        {text}
        {makeDefaultError ? <span role="alert"> {makeDefaultError}</span> : null}
      </span>
      {canMakeDefault ? (
        <button type="button" className="wb-saved-login-link" onClick={onMakeDefault}>
          Make default
        </button>
      ) : null}
      <Button type="button" variant="quiet" size="icon-xs" aria-label="Dismiss" onClick={onDismiss}>
        ×
      </Button>
    </div>
  );
};
