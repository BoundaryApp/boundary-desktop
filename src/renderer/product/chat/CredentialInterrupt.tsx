import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  HermesChatCredentialRequestEvent,
  HermesChatCredentialRespondPayload,
} from '../../../shared/types/hermesChat';
import { InterruptCard } from '../../components/ui/interrupt-card';
import {
  credentialKicker,
  credentialNote,
  credentialValueLabel,
  credentialWhy,
  integrationKeyNote,
  KEYS_NOT_HERE_WARNING,
  savedKeyLine,
  USED_FOR_HINT,
} from './credentialCopy';
import { Input } from '../../components/ui/input';
import { Field } from '../../components/ui/field';
import { Segmented, type SegmentedOption } from '../../components/ui/segmented';
import type { KeyPlacement } from '../../../shared/types/integrationKeys';
import { parseKeyHost, validPlacementName } from '../../../shared/integrationKeyHost';

type PlacementKind = KeyPlacement['kind'];

const PLACEMENT_OPTIONS: SegmentedOption<PlacementKind>[] = [
  { value: 'bearer', label: 'Bearer token' },
  { value: 'header', label: 'Header' },
  { value: 'query', label: 'Query' },
];

interface CredentialInterruptProps {
  request: HermesChatCredentialRequestEvent;
  queueSize: number;
  busy?: boolean;
  error?: string | null;
  /** `value` / `login` absent = skip. */
  onRespond: (answer: Omit<HermesChatCredentialRespondPayload, 'rpcRequestId'>) => void;
}

/** Where the answer goes, then the last send error. Shared by the credential cards. */
export const CredentialNote: React.FC<{ id: string; note: string; error: string | null }> = ({
  id,
  note,
  error,
}) => (
  <>
    <p className="wb-credential-note" id={id}>
      {note}
    </p>
    {error ? (
      <p className="wb-credential-error" role="alert">
        {error}
      </p>
    ) : null}
  </>
);

/**
 * Masked prompt for a Hermes credential request, in the ADR 0006 interrupt slot.
 * Values live only in this component's state until submit, and are cleared on
 * submit and on a new request.
 */
export const CredentialInterrupt: React.FC<CredentialInterruptProps> = ({
  request,
  queueSize,
  busy = false,
  error = null,
  onRespond,
}) => {
  const isLogin = request.kind === 'vault.save_login';
  const [identifier, setIdentifier] = useState('');
  const [value, setValue] = useState('');
  // Integration keys (ADR 0082 §2): the site the key is bound to and where it goes.
  const keysHere = request.kind === 'secret' && request.keysHere === true;
  const keysNotHere = request.kind === 'secret' && request.keysHere === false;
  const [host, setHost] = useState(request.helpHost ?? '');
  const [placementKind, setPlacementKind] = useState<PlacementKind>('bearer');
  const [placementName, setPlacementName] = useState('');
  const firstRef = useRef<HTMLInputElement | null>(null);
  const ids = { host: useId(), placement: useId(), name: useId() };

  useEffect(() => {
    setIdentifier('');
    setValue('');
    setHost(request.helpHost ?? '');
    setPlacementKind('bearer');
    setPlacementName('');
    firstRef.current?.focus();
  }, [request.rpcRequestId, request.helpHost]);

  const boundHost = keysHere ? parseKeyHost(host) : null;
  const placement: KeyPlacement | null =
    placementKind === 'bearer'
      ? { kind: 'bearer' }
      : validPlacementName(placementName.trim())
        ? { kind: placementKind, name: placementName.trim() }
        : null;
  const canSave = value.length > 0 && !busy && (!keysHere || (boundHost !== null && placement !== null));

  const save = useCallback(() => {
    if (!canSave) return;
    const answer = isLogin
      ? { login: { identifier, password: value } }
      : keysHere && boundHost && placement
        ? { value, integrationKey: { host: boundHost, placement } }
        : { value };
    setValue('');
    setIdentifier('');
    onRespond(answer);
  }, [boundHost, canSave, identifier, isLogin, keysHere, onRespond, placement, value]);

  const useSaved = useCallback(() => {
    if (busy) return;
    setValue('');
    onRespond({ integrationKey: { useSaved: true } });
  }, [busy, onRespond]);

  const skip = useCallback(() => {
    if (busy) return;
    setValue('');
    setIdentifier('');
    onRespond({});
  }, [busy, onRespond]);

  const valueLabel = credentialValueLabel(request);
  const isCode = request.kind === 'vault.code';

  return (
    <InterruptCard
      as="form"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      className="wb-credential"
      labelledBy="wb-credential-title"
      describedBy="wb-credential-note"
      kicker={credentialKicker(request)}
      kickerId="wb-credential-title"
      warn
      queueSize={queueSize}
      busy={busy}
      // Enter submits through the form.
      onEscape={skip}
    >
      <p className="why">{credentialWhy(request)}</p>
      <div className="wb-credential-fields">
        {isLogin ? (
          <label className="wb-field">
            <span>Username or email</span>
            <Input
              ref={firstRef}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={identifier}
              disabled={busy}
              onChange={(event) => setIdentifier(event.target.value)}
            />
          </label>
        ) : null}
        <label className="wb-field">
          <span>{valueLabel}</span>
          <Input
            ref={isLogin ? undefined : firstRef}
            type={isCode ? 'text' : 'password'}
            inputMode={isCode ? 'numeric' : undefined}
            autoComplete={isCode ? 'one-time-code' : 'off'}
            spellCheck={false}
            className={isCode ? undefined : 'font-mono'}
            value={value}
            disabled={busy}
            onChange={(event) => setValue(event.target.value)}
          />
        </label>
        {keysHere ? (
          <>
            <Field label="Used for" htmlFor={ids.host} hint={USED_FOR_HINT}>
              <Input
                id={ids.host}
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="api.example.com"
                value={host}
                disabled={busy}
                onChange={(event) => setHost(event.target.value)}
              />
            </Field>
            <div className="wb-field">
              <span className="wb-field-label" id={ids.placement}>
                Key goes in
              </span>
              <Segmented<PlacementKind>
                aria-labelledby={ids.placement}
                options={PLACEMENT_OPTIONS}
                value={placementKind}
                onChange={setPlacementKind}
                size="sm"
                disabled={busy}
              />
            </div>
            {placementKind !== 'bearer' ? (
              <Field label={placementKind === 'header' ? 'Header name' : 'Parameter name'} htmlFor={ids.name}>
                <Input
                  id={ids.name}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                  placeholder={placementKind === 'header' ? 'X-Api-Key' : 'api_key'}
                  value={placementName}
                  disabled={busy}
                  onChange={(event) => setPlacementName(event.target.value)}
                />
              </Field>
            ) : null}
          </>
        ) : null}
      </div>
      {keysHere && request.savedKey ? (
        <p className="wb-credential-note">{savedKeyLine(request.envVar, request.savedKey.host)}</p>
      ) : null}
      {keysNotHere ? <p className="wb-credential-note">{KEYS_NOT_HERE_WARNING}</p> : null}
      <CredentialNote
        id="wb-credential-note"
        note={keysHere ? integrationKeyNote(boundHost ?? '') : credentialNote(request)}
        error={error}
      />
      <div className="wb-approve-actions">
        <button type="submit" className="run" disabled={!canSave}>
          {keysHere && request.savedKey ? 'Replace' : 'Save'} <kbd>↵</kbd>
        </button>
        {keysHere && request.savedKey ? (
          <button type="button" className="run" disabled={busy} onClick={useSaved}>
            Use saved key
          </button>
        ) : null}
        <button type="button" className="reject" disabled={busy} onClick={skip}>
          Skip
        </button>
      </div>
    </InterruptCard>
  );
};
