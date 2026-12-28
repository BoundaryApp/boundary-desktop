import React, { useState } from 'react';
import { Sheet, SheetConfirmActions } from '@boundaryapp/ui/sheet';
import { useSheetAction } from '@boundaryapp/ui/use-sheet-action';
import { OwnerLoginFields, type OwnerLoginDraft } from './SharedServices';
import { entryName } from './addonCopy';
import { reloadTwenty } from './useTwenty';
import { APP_NAME } from '../../../shared/buildIdentity';

const NO_SERVICE = `Couldn’t reach ${APP_NAME}’s add-on service.`;

/** The sheet's line for a refusal, with how to revoke a key Boundary made and couldn't remove. */
function failureLine(message: string, leftKey?: string): string {
  return leftKey
    ? `${message} ${APP_NAME} couldn’t remove the key it made. Revoke “${leftKey}” in Twenty under Settings, then APIs & Webhooks.`
    : message;
}

/**
 * Makes a hosted workspace's read-only key with its owner's sign-in, which isn't kept (ADR 0072
 * §4). Twenty lets only a signed-in user make keys, so the read-write key can't.
 */
export const TwentyReadKeySheet: React.FC<{
  slug: string;
  onClose(): void;
  /** Opens the connect sheet to paste a read-only key instead. */
  onPaste?: () => void;
}> = ({ slug, onClose, onPaste }) => {
  const [owner, setOwner] = useState<OwnerLoginDraft>({ email: '', password: '' });
  const { busy, error, setError, run } = useSheetAction();
  const ready = owner.email.trim() !== '' && owner.password !== '';

  const refuse = (line: string) => {
    setError(line);
    setOwner((current) => ({ ...current, password: '' }));
  };

  const make = () =>
    run(async () => {
      setError(null);
      const reply = await window.electronAPI.addons.twenty.makeReadKey(slug, { email: owner.email.trim(), password: owner.password });
      if (!reply.success) return refuse(reply.error ?? NO_SERVICE);
      const result = reply.result;
      if ('message' in result) return refuse(failureLine(result.message, result.leftKey));
      void reloadTwenty();
      onClose();
    });

  return (
    <Sheet
      open
      onClose={onClose}
      busy={busy}
      titleId="twenty-read-key-title"
      title={`Make a read-only key for ${entryName('twenty', slug)}`}
      error={error}
      actions={
        <SheetConfirmActions
          busy={busy}
          onCancel={onClose}
          confirmLabel={busy ? 'Making key…' : 'Make key'}
          confirmDisabled={!ready}
          onConfirm={() => void make()}
        />
      }
    >
      <p className="wb-sheet-lede">
        {`${APP_NAME} signs in to this workspace as its owner once, makes a key named “Boundary read-only key (${entryName('twenty', slug)})” with a role that can only read records, and stores it on the workspace. Agents get it after the next restart. The sign-in isn’t kept.`}
      </p>
      <OwnerLoginFields
        idPrefix="twenty-read-key-owner"
        value={owner}
        disabled={busy}
        passwordHint="Used once to make the key."
        onChange={(next) => {
          setOwner(next);
          setError(null);
        }}
      />
      <p className="text-xs text-fg-muted">
        Owners who sign in with Google, Microsoft or single sign-on have no password {APP_NAME} can use. Create a read-only key in
        Twenty instead and paste it.{' '}
        {onPaste ? (
          <button type="button" className="cursor-pointer text-brand hover:underline" disabled={busy} onClick={onPaste}>
            Paste a key instead…
          </button>
        ) : null}
      </p>
    </Sheet>
  );
};
