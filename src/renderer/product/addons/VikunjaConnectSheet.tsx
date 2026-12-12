import React, { useEffect, useState } from 'react';
import { Callout } from '../../components/ui/alert';
import { ChoiceGroup } from '../../components/ui/choice-group';
import { ChoiceRow } from '../../components/ui/choice-row';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Radio } from '../../components/ui/radio';
import { Sheet, SheetConfirmActions } from '../../components/ui/sheet';
import { useSheetAction } from '../../components/ui/use-sheet-action';
import type { VikunjaAccess, VikunjaConnectInput, VikunjaConnectResult } from '../../../shared/types/addons';
import { vikunjaSlugProblem, vikunjaUrlProblem } from '../../../shared/vikunjaStores';
import { VIKUNJA_ACCESS_LABEL } from './addonCopy';
import { connectSheetFrame } from './addonFormParts';

// Connects a Vikunja the person already runs as a list store (CR 0051 R1). Main passes the token to
// `addon.sh connect vikunja`, which checks it against the server's MCP endpoint before saving. The
// token lives only in the controlled input, and the form unmounts, and forgets it, when the sheet
// closes.

const ACCESS_HELP: Record<VikunjaAccess, string> = {
  read: 'Agents read lists and tasks. Needs a read-only token.',
  write: 'Agents add, change and check off tasks. Needs a read-write token.',
};

type Failed = Extract<VikunjaConnectResult, { ok: false }>;

const ConnectForm: React.FC<{
  preset: { slug: string };
  onClose(): void;
  onConnected(slug: string): void;
  onChangeWay?(): void;
}> = ({ preset, onClose, onConnected, onChangeWay }) => {
  const [slug, setSlug] = useState(preset.slug);
  const [url, setUrl] = useState('');
  const [access, setAccess] = useState<VikunjaAccess>('write');
  const [token, setToken] = useState('');
  const [failure, setFailure] = useState<Failed | null>(null);
  const sheet = useSheetAction();
  const checking = sheet.busy;
  // What agents see a store as, `{slug}` standing for its name; no line until main answers.
  const [entryName, setEntryName] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    window.electronAPI.addons.vikunja
      .entryName()
      .then((name) => {
        if (current) setEntryName(name);
      })
      .catch((): void => undefined);
    return () => {
      current = false;
    };
  }, []);

  const slugProblem = slug ? vikunjaSlugProblem(slug) : null;
  const urlProblem = url ? vikunjaUrlProblem(url) : null;
  const ready = Boolean(slug && url && token) && !slugProblem && !urlProblem && !checking;
  const edited = () => {
    setFailure(null);
    sheet.setError(null);
  };

  const submit = async (replace: boolean) => {
    setFailure(null);
    const input: VikunjaConnectInput = {
      slug,
      url,
      access,
      tokenRo: access === 'read' ? token : '',
      tokenRw: access === 'write' ? token : '',
      replace,
    };
    await sheet.run(async () => {
      const reply = await window.electronAPI.addons.vikunja.connect(input);
      if (!reply.success) {
        sheet.setError(reply.error ?? 'Couldn’t reach Boundary’s add-on service.');
        return;
      }
      if (!reply.result.ok) {
        setFailure(reply.result as Failed);
        return;
      }
      onConnected(slug);
    });
  };

  const tokenLabel = access === 'write' ? 'Read-write token' : 'Read-only token';
  return (
    <Sheet
      open
      onClose={onClose}
      busy={checking}
      titleId="vikunja-connect-title"
      title="Connect a list store"
      {...connectSheetFrame(onChangeWay, checking)}
      actions={
        <SheetConfirmActions
          busy={checking}
          onCancel={onClose}
          confirmLabel={checking ? 'Checking…' : 'Check and connect'}
          confirmDisabled={!ready}
          onConfirm={() => void submit(false)}
        />
      }
    >
      <p className="wb-sheet-lede">Create tokens in Vikunja under Settings → API Tokens.</p>
      <Field
        label="Name"
        htmlFor="vikunja-connect-slug"
        hint={
          slugProblem ? (
            <span className="text-danger">{slugProblem}</span>
          ) : entryName ? (
            `Agents see this list store as ${entryName.replace('{slug}', slug || '…')}.`
          ) : undefined
        }
      >
        <Input
          id="vikunja-connect-slug"
          className="font-mono"
          aria-invalid={Boolean(slugProblem)}
          value={slug}
          disabled={checking}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setSlug(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <Field
        label="Vikunja address"
        htmlFor="vikunja-connect-url"
        hint={urlProblem ? <span className="text-danger">{urlProblem}</span> : 'The address you open Vikunja at.'}
      >
        <Input
          id="vikunja-connect-url"
          value={url}
          placeholder="https://todos.example.com"
          aria-invalid={Boolean(urlProblem)}
          disabled={checking}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setUrl(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <ChoiceGroup label="What agents may do" kind="radio" className="mb-3.5">
        {(['read', 'write'] as const).map((option) => (
          <ChoiceRow
            key={option}
            control={
              <Radio
                name="vikunja-connect-access"
                checked={access === option}
                disabled={checking}
                onChange={() => {
                  setAccess(option);
                  setToken('');
                  edited();
                }}
              />
            }
            title={VIKUNJA_ACCESS_LABEL[option]}
            description={ACCESS_HELP[option]}
          />
        ))}
      </ChoiceGroup>
      <Field label={tokenLabel} htmlFor="vikunja-connect-token">
        <Input
          id="vikunja-connect-token"
          type="password"
          className="font-mono"
          value={token}
          disabled={checking}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setToken(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <p className="mb-3 text-xs text-fg-faint">
        Boundary passes the token to the agent stack, which checks it with Vikunja before saving. Boundary doesn’t keep a
        copy.
      </p>
      {failure ? (
        <Callout variant="destructive" className="flex flex-col gap-1">
          <p>{failure.message}</p>
          {failure.reason === 'exists' ? (
            <button
              type="button"
              className="cursor-pointer self-start text-brand hover:underline"
              disabled={checking}
              onClick={() => void submit(true)}
            >
              Replace
            </button>
          ) : failure.saved ? (
            <p className="text-xs text-fg-muted">
              Boundary saved this list store, but the assistant didn’t reload. Agents see it after the assistant restarts.
            </p>
          ) : (
            <p className="text-xs text-fg-muted">Nothing was saved.</p>
          )}
        </Callout>
      ) : sheet.error ? (
        <Callout variant="destructive">{sheet.error}</Callout>
      ) : null}
    </Sheet>
  );
};

/** Mounts the form only while open, so closing the sheet drops everything typed, the token included. */
export const VikunjaConnectSheet: React.FC<{
  open: boolean;
  preset: { slug: string } | null;
  onClose(): void;
  onConnected(slug: string): void;
  /** Set when the store's Get opened this as its second step: back to the choice of ways. */
  onChangeWay?(): void;
}> = ({ open, preset, ...rest }) => (open ? <ConnectForm preset={preset ?? { slug: '' }} {...rest} /> : null);
