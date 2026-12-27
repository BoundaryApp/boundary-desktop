import React, { useState } from 'react';
import { Sheet, SheetConfirmActions } from '../../components/ui/sheet';
import { Radio } from '../../components/ui/radio';
import { ChoiceGroup } from '../../components/ui/choice-group';
import { ChoiceRow } from '../../components/ui/choice-row';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import type { AliasServiceId } from '../../../shared/types/addons';
import { ALIAS_SERVICES, aliasDomainProblem, aliasSlugProblem, aliasUrlProblem } from '../../../shared/emailAlias';
import { APP_NAME } from '../../../shared/buildIdentity';
import { ConnectFailure, useConnectCall } from './ConnectSheetParts';

// Connects a SimpleLogin or addy.io account (CR 0049 R1). Main passes the key to `addon.sh connect
// email-alias`, which checks it with the service before saving. The key lives only in the
// controlled input, and the form unmounts, and forgets it, when the sheet closes.

const KEY_HELP: Record<AliasServiceId, string> = {
  simplelogin: 'Create one on the API Key page of SimpleLogin’s web app.',
  addy: 'Create one in addy.io’s settings, under API.',
};

interface Props {
  /** Connecting the first account, which also turns the add-on on. */
  first?: boolean;
  onClose(): void;
  onConnected(slug: string): void;
  /** The connect failed after the account was stored, so what the owner shows is out of date. The sheet stays open. */
  onSaved(): void;
}

const problemOr = (problem: string | null, hint?: string): React.ReactNode =>
  problem ? <span className="text-danger">{problem}</span> : hint;

const ConnectForm: React.FC<Props> = ({ first = false, onClose, onConnected, onSaved }) => {
  const [service, setService] = useState<AliasServiceId>('simplelogin');
  const [slug, setSlug] = useState(first ? 'home' : '');
  const [url, setUrl] = useState(ALIAS_SERVICES.simplelogin.url);
  const [apiKey, setApiKey] = useState('');
  const [domain, setDomain] = useState('');
  const { busy, error, failure, edited, connect } = useConnectCall();

  const slugProblem = slug ? aliasSlugProblem(slug) : null;
  const urlProblem = url ? aliasUrlProblem(url) : null;
  const domainProblem = aliasDomainProblem(domain);
  const ready = Boolean(slug && url && apiKey) && !slugProblem && !urlProblem && !domainProblem && !busy;
  /** A key and a domain belong to one service, so neither goes to the other. */
  const pick = (next: AliasServiceId) => {
    if (next === service) return;
    setService(next);
    setUrl(ALIAS_SERVICES[next].url);
    setApiKey('');
    setDomain('');
    edited();
  };

  const submit = (replace: boolean) =>
    connect(
      async () => {
        const reply = await window.electronAPI.addons.alias.connect({ slug, service, url, apiKey, domain, replace });
        if (reply.success && 'saved' in reply.result && reply.result.saved) onSaved();
        return reply;
      },
      () => onConnected(slug)
    );

  const field = { disabled: busy, autoComplete: 'off', spellCheck: false } as const;
  return (
    <Sheet
      open
      onClose={onClose}
      busy={busy}
      titleId="alias-connect-title"
      title="Connect an alias service"
      className="wb-sheet-wide"
      actions={
        <SheetConfirmActions
          busy={busy}
          onCancel={onClose}
          confirmLabel={busy ? 'Connecting…' : 'Check and connect'}
          confirmDisabled={!ready}
          onConfirm={() => void submit(false)}
        />
      }
    >
      <p className="wb-sheet-lede">
        The Assistant makes aliases on this account when you ask for one. Mail to an alias goes to the account’s default
        mailbox.
      </p>
      <ChoiceGroup label="Service" kind="radio" className="mb-3.5">
        {(Object.keys(ALIAS_SERVICES) as AliasServiceId[]).map((id) => (
          <ChoiceRow
            key={id}
            control={<Radio name="alias-connect-service" checked={service === id} disabled={busy} onChange={() => pick(id)} />}
            title={ALIAS_SERVICES[id].name}
          />
        ))}
      </ChoiceGroup>
      <Field
        label="Name"
        htmlFor="alias-connect-slug"
        hint={problemOr(slugProblem, `The Assistant sees this account as alias-${slug || '…'}.`)}
      >
        <Input
          {...field}
          id="alias-connect-slug"
          className="font-mono"
          aria-invalid={Boolean(slugProblem)}
          value={slug}
          onChange={(e) => {
            setSlug(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <Field
        label="Service address"
        htmlFor="alias-connect-url"
        hint={problemOr(urlProblem, 'Change it only for a service you run yourself. It must be reachable on the internet.')}
      >
        <Input
          {...field}
          id="alias-connect-url"
          aria-invalid={Boolean(urlProblem)}
          value={url}
          onChange={(e) => {
            setUrl(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <Field label="API key" htmlFor="alias-connect-key" hint={KEY_HELP[service]}>
        <Input
          {...field}
          id="alias-connect-key"
          type="password"
          className="font-mono"
          value={apiKey}
          onChange={(e) => {
            setApiKey(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <Field
        label="Domain for new aliases (optional)"
        htmlFor="alias-connect-domain"
        hint={problemOr(
          domainProblem,
          'Leave empty to let the service pick. A domain your account can’t use shows up only when the first alias is made.'
        )}
      >
        <Input
          {...field}
          id="alias-connect-domain"
          aria-invalid={Boolean(domainProblem)}
          value={domain}
          onChange={(e) => {
            setDomain(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <p className="mb-3 text-xs text-fg-faint">
        {APP_NAME} passes the key to the agent stack, which checks it with {ALIAS_SERVICES[service].name} before saving.{' '}
        {APP_NAME} doesn’t keep a copy.
      </p>
      {busy && first ? (
        <p className="mb-3 text-xs text-fg-muted">The first account also sets up the add-on, which can take a few minutes.</p>
      ) : null}
      <ConnectFailure
        failure={failure}
        error={error}
        busy={busy}
        savedText={
          first
            ? 'The account is saved, but Email aliases isn’t on. Turn it on from its page.'
            : 'The account is saved, but the Assistant may not have it yet. Turn Email aliases off and on again on its page.'
        }
        onReplace={() => void submit(true)}
      />
    </Sheet>
  );
};

/** Mounts the form only while open, so closing the sheet drops everything typed, the key included. */
export const EmailAliasConnectSheet: React.FC<Props & { open: boolean }> = ({ open, ...rest }) =>
  open ? <ConnectForm {...rest} /> : null;
