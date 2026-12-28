import React, { useId } from 'react';
import { STACK_LISTENER_SETUP_COMMAND } from '../../shared/stackListenerCommand';
import type { SshLocationDraft, StackLinkKeyResult } from '../../shared/types/stackLocation';
import { Callout } from '@boundaryapp/ui/alert';
import { Button } from '@boundaryapp/ui/button';
import { ChoiceGroup } from '@boundaryapp/ui/choice-group';
import { ChoiceRow } from '@boundaryapp/ui/choice-row';
import { Field } from '@boundaryapp/ui/field';
import { Input } from '@boundaryapp/ui/input';
import { NativeSelect } from '@boundaryapp/ui/native-select';
import { Radio } from '@boundaryapp/ui/radio';
import { CopyCommand } from './stackLocationCallouts';

interface SshLocationFormProps {
  draft: SshLocationDraft;
  setDraft: (change: Partial<SshLocationDraft>) => void;
  /** The listener key typed before switching to **Address**, so switching back finds it again. */
  heldKey: string;
  setHeldKey: (key: string) => void;
  /** The key file dialog is open. */
  pickingKey: boolean;
  onPickKeyFile: () => void;
  /** This computer's listener key and allow command; null until main has read them. */
  linkKey: StackLinkKeyResult | null;
  onRetryLinkKey: () => void;
  /** An install or a switch is under way, so nothing can be edited. */
  busy: boolean;
  checking: boolean;
  onCheck: () => void;
  /** Shown above **Check connection**. */
  note: string;
}

/** The form for a stack on another computer: how to reach it, sign in, and its stack folder. */
export const SshLocationForm: React.FC<SshLocationFormProps> = ({
  draft,
  setDraft,
  heldKey,
  setHeldKey,
  pickingKey,
  onPickKeyFile,
  linkKey,
  onRetryLinkKey,
  busy,
  checking,
  onCheck,
  note,
}) => {
  const ids = { host: useId(), port: useId(), user: useId(), key: useId(), folder: useId(), listener: useId() };
  const reachName = useId();
  return (
    <form
      className="flex flex-col"
      aria-label="Another computer"
      onSubmit={(event) => {
        event.preventDefault();
        onCheck();
      }}
    >
      <ChoiceGroup kind="radio" label="Reach it by" className="mb-2 flex flex-col gap-1">
        <ChoiceRow
          control={
            <Radio
              name={reachName}
              checked={!draft.via}
              disabled={busy}
              onChange={() => {
                if (draft.via) setHeldKey(draft.via.listenerKey);
                setDraft({ via: undefined });
              }}
            />
          }
          title="Address"
        />
        <ChoiceRow
          control={
            <Radio
              name={reachName}
              checked={Boolean(draft.via)}
              disabled={busy}
              onChange={() => setDraft({ via: { kind: 'listener', listenerKey: heldKey } })}
            />
          }
          title="Listener key"
        />
      </ChoiceGroup>
      {draft.via ? (
        <>
          <Field
            label="Listener key"
            htmlFor={ids.listener}
            hint={
              <>
                On that computer, download ssh-listener.sh from the agent stack’s release and run{' '}
                <code className="font-mono">{STACK_LISTENER_SETUP_COMMAND}</code>. It prints the key.
              </>
            }
          >
            <Input
              id={ids.listener}
              className="font-mono"
              value={draft.via.listenerKey}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              onChange={(event) => setDraft({ via: { kind: 'listener', listenerKey: event.target.value } })}
            />
          </Field>
          <div className="mb-2 flex flex-col gap-1">
            <span className="text-fg-muted">This computer</span>
            {linkKey?.success ? (
              <>
                <p>Run this on that computer to let this computer in:</p>
                <CopyCommand command={linkKey.allowCommand} />
              </>
            ) : linkKey && 'error' in linkKey ? (
              <Callout variant="warn" layout="stacked">
                <p>{linkKey.error}</p>
                <div className="wb-callout-actions flex flex-wrap gap-2">
                  <Button variant="secondary" type="button" onClick={onRetryLinkKey}>
                    Try again
                  </Button>
                </div>
              </Callout>
            ) : null}
          </div>
        </>
      ) : (
        <div className="grid grid-cols-[2fr_1fr] gap-x-2.5">
          <Field label="Host" htmlFor={ids.host}>
            <Input
              id={ids.host}
              className="font-mono"
              value={draft.host}
              placeholder="homeserver.local"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              onChange={(event) => setDraft({ host: event.target.value })}
            />
          </Field>
          <Field label="Port" htmlFor={ids.port}>
            <Input
              id={ids.port}
              className="font-mono"
              inputMode="numeric"
              value={String(draft.port)}
              disabled={busy}
              onChange={(event) => setDraft({ port: Number(event.target.value.replace(/\D/g, '')) || 0 })}
            />
          </Field>
        </div>
      )}
      <div className="grid grid-cols-[2fr_1fr] gap-x-2.5">
        <Field label="User" htmlFor={ids.user}>
          <Input
            id={ids.user}
            className="font-mono"
            value={draft.user}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(event) => setDraft({ user: event.target.value })}
          />
        </Field>
        <Field
          label="Sign in with"
          htmlFor={ids.key}
          hint={
            draft.key.kind === 'file' ? (
              <>
                <span className="break-all font-mono">{draft.key.path}</span>{' '}
                <Button variant="link" disabled={busy || pickingKey} onClick={onPickKeyFile}>
                  Choose another key…
                </Button>
              </>
            ) : (
              'Or a key file without a passphrase'
            )
          }
        >
          <NativeSelect
            id={ids.key}
            value={draft.key.kind}
            disabled={busy || pickingKey}
            onChange={(event) => {
              if (event.target.value === 'agent') setDraft({ key: { kind: 'agent' } });
              else onPickKeyFile();
            }}
          >
            <option value="agent">SSH agent</option>
            <option value="file">Key file…</option>
          </NativeSelect>
        </Field>
      </div>
      <Field label="Stack folder on that computer" htmlFor={ids.folder}>
        <Input
          id={ids.folder}
          className="font-mono"
          value={draft.stackFolder}
          placeholder={`/home/${draft.user.trim() || 'you'}/agent-stack`}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          onChange={(event) => setDraft({ stackFolder: event.target.value })}
        />
      </Field>
      <p className="wb-settings-hint">{note}</p>
      <div className="mt-2 flex justify-end">
        <Button variant="primary" type="submit" disabled={busy || checking}>
          {checking ? 'Checking…' : 'Check connection'}
        </Button>
      </div>
    </form>
  );
};
