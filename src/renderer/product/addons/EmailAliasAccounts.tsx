import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Callout } from '../../components/ui/alert';
import { useSheetAction } from '../../components/ui/use-sheet-action';
import type { AliasAccount, AliasAction, EmailAlias } from '../../../shared/types/addons';
import { ALIAS_SERVICES } from '../../../shared/emailAlias';
import { ConfirmSheet } from './AddonDetailParts';
import { DisconnectConfirm } from './ConnectSheetParts';
import { Panel } from './AddonPanel';
import { callIpc, lineFromIpc } from './addonPageActions';

// The connected alias accounts, each with the aliases the Assistant made on it. The list comes from
// the service when the page opens and on Refresh, never in the background.

const LINK = 'cursor-pointer text-brand hover:underline disabled:opacity-50';

/** `2026-12-22` as a local date, without the time zone moving it a day. */
function dayText(created: string): string {
  const day = new Date(`${created}T00:00:00Z`);
  return Number.isNaN(day.getTime()) ? created : day.toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
}

const CHANGE_FAILED: Record<AliasAction, string> = {
  enable: 'Couldn’t turn the alias on.',
  disable: 'Couldn’t turn the alias off.',
  delete: 'Couldn’t delete the alias.',
};

const AliasRow: React.FC<{ alias: EmailAlias; busy: boolean; onChange(action: 'enable' | 'disable'): void; onDelete(): void }> = ({
  alias,
  busy,
  onChange,
  onDelete,
}) => (
  <li aria-label={alias.address} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-2 text-xs">
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="font-medium text-fg">{alias.origin}</span>
      <span className="font-mono text-2xs break-all text-fg-muted select-text">{alias.address}</span>
    </span>
    <span className="text-fg-faint">{dayText(alias.created)}</span>
    <span className="w-6 text-fg-muted">{alias.enabled ? 'On' : 'Off'}</span>
    <button type="button" className={LINK} disabled={busy} onClick={() => onChange(alias.enabled ? 'disable' : 'enable')}>
      {alias.enabled ? 'Turn off' : 'Turn on'}
    </button>
    {alias.enabled ? null : (
      <button type="button" className="cursor-pointer text-danger hover:underline" disabled={busy} onClick={onDelete}>
        Delete…
      </button>
    )}
  </li>
);

const Account: React.FC<{ account: AliasAccount; locked: boolean; onDisconnect(): void }> = ({ account, locked, onDisconnect }) => {
  const { slug } = account;
  const [aliases, setAliases] = useState<EmailAlias[] | null>(null);
  const [deleting, setDeleting] = useState<EmailAlias | null>(null);
  // Reads and changes take turns: every control waits while one runs.
  const { busy: running, error, setError, run } = useSheetAction();
  const busy = locked || running;

  const load = useCallback(
    () =>
      run(async () => {
        const result = await callIpc(() => window.electronAPI.addons.alias.list(slug), 'Couldn’t read the aliases.');
        if (typeof result === 'string') setError(result);
        else if (result.success) setAliases(result.aliases);
      }),
    [slug, run, setError]
  );
  useEffect(() => {
    void load();
  }, [load]);

  const change = async (alias: EmailAlias, action: AliasAction) => {
    await run(async () => {
      const failure = await lineFromIpc(() => window.electronAPI.addons.alias.change(slug, alias.id, action), CHANGE_FAILED[action]);
      if (failure) {
        setError(failure);
        return;
      }
      setAliases((rows) =>
        action === 'delete'
          ? (rows ?? []).filter((a) => a.id !== alias.id)
          : (rows ?? []).map((a) => (a.id === alias.id ? { ...a, enabled: action === 'enable' } : a))
      );
    });
    setDeleting(null);
  };

  return (
    <li aria-label={slug} className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
        <span className="text-ui font-medium text-fg">{slug}</span>
        <span className="flex-1 text-fg-faint">
          {[ALIAS_SERVICES[account.service].name, account.host, account.domain && `new aliases on ${account.domain}`]
            .filter(Boolean)
            .join(' · ')}
        </span>
        <button type="button" className={LINK} disabled={busy} onClick={() => void load()}>
          Refresh
        </button>
        <button type="button" className="cursor-pointer text-danger hover:underline" disabled={busy} onClick={onDisconnect}>
          Disconnect…
        </button>
      </div>
      {error ? <Callout variant="destructive">{error}</Callout> : null}
      {aliases?.length ? (
        <ul aria-label={`Aliases on ${slug}`} className="flex flex-col">
          {aliases.map((alias) => (
            <AliasRow
              key={alias.id}
              alias={alias}
              busy={busy}
              onChange={(action) => void change(alias, action)}
              onDelete={() => setDeleting(alias)}
            />
          ))}
        </ul>
      ) : aliases ? (
        <p className="text-xs text-fg-muted">The Assistant hasn’t made any aliases on this account.</p>
      ) : error ? null : (
        <p className="text-xs text-fg-faint">Reading aliases…</p>
      )}
      <ConfirmSheet
        open={deleting !== null}
        busy={running}
        titleId={`alias-delete-${slug}`}
        title="Delete this alias?"
        confirmLabel="Delete"
        busyLabel="Deleting…"
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) void change(deleting, 'delete');
        }}
      >
        {`Mail to ${deleting?.address ?? ''} stops for good, including password resets from ${deleting?.origin ?? ''}. The account and its saved login aren’t changed.`}
      </ConfirmSheet>
    </li>
  );
};

export const EmailAliasAccounts: React.FC<{
  /** Null until main has read them. */
  accounts: AliasAccount[] | null;
  busy: boolean;
  onDisconnect(slug: string): void;
  /** Left out while the add-on is off. */
  onConnect?(): void;
}> = ({ accounts, busy, onDisconnect, onConnect }) => {
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <Panel
      title="Accounts and aliases"
      lead="Only aliases the Assistant made are listed. Your other aliases stay in the service’s own app."
    >
      {accounts === null ? (
        <p className="text-xs text-fg-faint">Reading accounts…</p>
      ) : accounts.length ? (
        <ul aria-label="Alias accounts" className="flex flex-col">
          {accounts.map((account) => (
            <Account
              key={account.slug}
              account={account}
              locked={busy}
              onDisconnect={() => setConfirm(account.slug)}
            />
          ))}
        </ul>
      ) : (
        <p className="text-xs text-fg-muted">No account is connected, so the Assistant can’t make aliases.</p>
      )}
      {onConnect ? (
        <div>
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onConnect}>
            Connect an account
          </Button>
        </div>
      ) : null}
      <DisconnectConfirm
        titleId="alias-disconnect-title"
        name={confirm}
        busy={busy}
        onClose={() => setConfirm(null)}
        onDisconnect={onDisconnect}
      >
        The Assistant stops making aliases on this account. Existing aliases stay on the service and keep forwarding mail.
      </DisconnectConfirm>
    </Panel>
  );
};
