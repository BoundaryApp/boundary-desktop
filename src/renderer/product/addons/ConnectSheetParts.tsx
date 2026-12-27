import React, { useState } from 'react';
import { Callout } from '../../components/ui/alert';
import { useSheetAction } from '../../components/ui/use-sheet-action';
import type { IpcResult } from '../../../shared/ipc/result';
import { APP_NAME } from '../../../shared/buildIdentity';
import { ConfirmSheet } from './AddonDetailParts';

// What the sheets that connect an instance through `addon.sh connect` share: the call, its failure
// and the confirm that disconnects one again.

export interface ConnectFailed {
  ok: false;
  reason: string;
  message: string;
  saved: boolean;
}

/** One connect at a time, with the last failure until something is edited. */
export function useConnectCall() {
  const [failure, setFailure] = useState<ConnectFailed | null>(null);
  const { busy, error, setError, run } = useSheetAction();
  const edited = () => {
    setFailure(null);
    setError(null);
  };
  const connect = async (call: () => Promise<IpcResult<{ result: { ok: true } | ConnectFailed }>>, done: () => void): Promise<void> => {
    setFailure(null);
    await run(async () => {
      const reply = await call();
      if (!reply.success) {
        setError(reply.error ?? `Couldn’t reach ${APP_NAME}’s add-on service.`);
        return;
      }
      if (!reply.result.ok) {
        setFailure(reply.result as ConnectFailed);
        return;
      }
      done();
    });
  };
  return { busy, error, failure, edited, connect };
}

/** Why the connect failed, with Replace when the name is taken, or whether anything was saved. */
export const ConnectFailure: React.FC<{
  failure: ConnectFailed | null;
  error: string | null;
  busy: boolean;
  /** The line for an instance that was saved though the connect failed. */
  savedText: string;
  onReplace(): void;
}> = ({ failure, error, busy, savedText, onReplace }) => {
  if (!failure) return error ? <Callout variant="destructive">{error}</Callout> : null;
  return (
    <Callout variant="destructive" className="flex flex-col gap-1">
      <p>{failure.message}</p>
      {failure.reason === 'exists' ? (
        <button type="button" className="cursor-pointer self-start text-brand hover:underline" disabled={busy} onClick={onReplace}>
          Replace
        </button>
      ) : (
        <p className="text-xs text-fg-muted">{failure.saved ? savedText : 'Nothing was saved.'}</p>
      )}
    </Callout>
  );
};

/** Asks before it disconnects the instance `name`; closed while that is null. */
export const DisconnectConfirm: React.FC<{
  titleId: string;
  name: string | null;
  busy: boolean;
  onClose(): void;
  onDisconnect(name: string): void;
  children: React.ReactNode;
}> = ({ titleId, name, busy, onClose, onDisconnect, children }) => (
  <ConfirmSheet
    open={name !== null}
    busy={busy}
    titleId={titleId}
    title={`Disconnect ${name ?? ''}?`}
    confirmLabel="Disconnect"
    busyLabel="Disconnecting…"
    onCancel={onClose}
    onConfirm={() => {
      if (name) onDisconnect(name);
      onClose();
    }}
  >
    {children}
  </ConfirmSheet>
);
