import React, { useEffect, useState } from 'react';
import type { LoginSaveOptions } from '../../../shared/types/loginSaves';
import { Checkbox } from '../../components/ui/checkbox';
import { ChoiceRow } from '../../components/ui/choice-row';
import { NativeSelect } from '../../components/ui/native-select';

/** The new-login card's Bitwarden choice: what main offers, and what the person has picked. */
export interface LoginSavePick {
  options: LoginSaveOptions;
  on: boolean;
  account: string;
}

/**
 * Asks main what the card can offer for this request, and again when Bitwarden's accounts change.
 * Null while there is no account to save to, and until main answers.
 */
export function useLoginSavePick(rpcRequestId: string): [LoginSavePick | null, (pick: LoginSavePick) => void] {
  const [pick, setPick] = useState<LoginSavePick | null>(null);
  useEffect(() => {
    let current = true;
    setPick(null);
    const read = (): void =>
      void window.electronAPI.hermesChat
        .getLoginSaveOptions(rpcRequestId)
        .then((options) => {
          if (!current) return;
          // A later read keeps what the person picked, while that account is still there.
          setPick((prev) => {
            if (!options) return null;
            const kept = prev && options.accounts.some((a) => a.slug === prev.account);
            return kept ? { ...prev, options } : { options, on: options.on, account: options.account };
          });
        })
        .catch((): void => undefined);
    read();
    const off = window.electronAPI.addons.bitwarden.onChanged(read);
    return () => {
      current = false;
      off();
    };
  }, [rpcRequestId]);
  return [pick, setPick];
}

/** **Also save to Bitwarden** on the new-login card, with a picker when several accounts are connected. */
export const LoginSaveRow: React.FC<{
  pick: LoginSavePick;
  disabled: boolean;
  onPick: (pick: LoginSavePick) => void;
}> = ({ pick, disabled, onPick }) => {
  const { accounts, savedTo } = pick.options;
  const several = accounts.length > 1;
  const locked = accounts.some((account) => account.slug === pick.account && account.locked);
  return (
    <div className="wb-login-save">
      <div className="wb-login-save-row">
        <ChoiceRow
          control={
            <Checkbox checked={pick.on} disabled={disabled} onChange={(event) => onPick({ ...pick, on: event.target.checked })} />
          }
          title={several ? 'Also save to Bitwarden' : `Also save to Bitwarden (${pick.account})`}
        />
        {several ? (
          <NativeSelect
            size="sm"
            aria-label="Bitwarden account"
            value={pick.account}
            disabled={disabled || !pick.on}
            onChange={(event) => onPick({ ...pick, account: event.target.value })}
          >
            {accounts.map(({ slug }) => (
              <option key={slug} value={slug}>
                {slug}
              </option>
            ))}
          </NativeSelect>
        ) : null}
      </div>
      {pick.on && locked ? (
        <p className="wb-credential-note">{pick.account} is locked. You can unlock it after the login is created.</p>
      ) : null}
      {!pick.on && savedTo ? (
        <p className="wb-credential-note">Bitwarden ({savedTo}) keeps the old password.</p>
      ) : null}
    </div>
  );
};
