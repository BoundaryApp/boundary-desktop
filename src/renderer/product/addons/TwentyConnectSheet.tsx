import React, { useState } from 'react';
import { Callout } from '@boundaryapp/ui/alert';
import { Input } from '@boundaryapp/ui/input';
import { Field } from '@boundaryapp/ui/field';
import { Sheet, SheetConfirmActions } from '@boundaryapp/ui/sheet';
import { useSheetAction } from '@boundaryapp/ui/use-sheet-action';
import type { TwentyAccess, TwentyConnectInput, TwentyConnectResult } from '../../../shared/types/addons';
import { ADDON_SLUG_RULE, TWENTY_CONNECT_ACCESS_HELP, entryName } from './addonCopy';
import { AccessRadios, connectSheetFrame } from './addonFormParts';
import { reloadTwenty } from './useTwenty';
import { ADDON_SLUG } from '../../../shared/utils/slug';
import { APP_NAME } from '../../../shared/buildIdentity';
import { THIS_HOST } from '../thisHost';

// The form for connecting a hosted Twenty workspace (docs/addons-ux-study/phase4.html, the
// connect dialog). Main passes the keys to `crm.sh add`, which checks each one with Twenty
// before saving. The keys live only in the two controlled inputs, and the form unmounts, and
// forgets them, when the sheet closes.

const URL_START = /^https?:\/\/\S+$/;
const KEY_NAME = { RW: 'read-write', RO: 'read-only' } as const;

type Failed = Extract<TwentyConnectResult, { ok: false }>;
type Row = { text: string; look: 'run' | 'pending' | 'done' | 'fail' };

function failureText(result: Failed, url: string): { title: string; body: string } {
  const key = result.key ? KEY_NAME[result.key] : null;
  switch (result.reason) {
    case 'no-answer':
      return {
        title: `No answer from ${url}`,
        body: 'Check the address. It should be the address you open Twenty at, without a path.',
      };
    case 'certificate':
      return {
        title: `Couldn’t verify the certificate at ${url}`,
        body: 'The agent stack couldn’t verify that server’s HTTPS certificate, so it sent no keys. Check the address and the certificate.',
      };
    case 'rejected':
      return {
        title: `Twenty rejected the ${key} key`,
        body: `It answered ${result.status}. Check that you copied the whole key and that it hasn’t been revoked.`,
      };
    case 'exists':
      return { title: 'That name is taken', body: result.message };
    case 'no-catalog':
      return {
        title: 'This Twenty doesn’t list the tools agents use',
        body: `Both keys worked, but agents reach records through get_tool_catalog, learn_tools and execute_tool, and ${url} doesn’t list all three. This version of Twenty may need a newer agent stack.`,
      };
    case 'invalid':
      return { title: `${APP_NAME} couldn’t use these details`, body: result.message };
    case 'failed':
      return {
        title: key ? `Twenty couldn’t check the ${key} key` : 'The check didn’t finish',
        body: result.message,
      };
  }
}

/** The checks, as far as they got: `failedAt` is the row that stopped the run, or null. */
function checkRows(url: string, keys: Array<'RW' | 'RO'>, outcome: 'running' | 'ok' | Failed): Row[] {
  const names: Row[] = [
    { text: `Reaching ${url}/mcp`, look: 'pending' },
    ...keys.map((k): Row => ({ text: `Checking the ${KEY_NAME[k]} key`, look: 'pending' })),
  ];
  if (outcome === 'running') return names.map((r, i) => ({ ...r, look: i === 0 ? 'run' : 'pending' }));
  if (outcome === 'ok') return names.map((r) => ({ ...r, look: 'done' }));
  // Every key passed; the stack's tool check came after them.
  if (outcome.reason === 'no-catalog') {
    return [...names.map((r): Row => ({ ...r, look: 'done' })), { text: 'Checking the tools Twenty lists', look: 'fail' }];
  }
  const at = outcome.reason === 'no-answer' || outcome.reason === 'certificate' ? 0 : outcome.key ? 1 + keys.indexOf(outcome.key) : -1;
  if (at < 0) return [];
  return names.slice(0, at + 1).map((r, i) => ({ ...r, look: i === at ? 'fail' : 'done' }));
}

/** A connected workspace to connect again, such as to add a read-only key before sharing it. */
export interface ReplacingWorkspace {
  slug: string;
  url: string;
  access: TwentyAccess;
}

const ConnectForm: React.FC<{ existing: string[]; replacing?: ReplacingWorkspace; onClose(): void; onChangeWay?(): void }> = ({
  existing,
  replacing,
  onClose,
  onChangeWay,
}) => {
  const [url, setUrl] = useState(replacing?.url ?? '');
  const [slug, setSlug] = useState(replacing?.slug ?? '');
  const [rw, setRw] = useState('');
  const [ro, setRo] = useState('');
  const [access, setAccess] = useState<TwentyAccess>(replacing?.access ?? 'write');
  const [replace, setReplace] = useState(replacing !== undefined);
  const sheet = useSheetAction();
  const checking = sheet.busy;
  const [returned, setFailure] = useState<{ title: string; body: string; rows: Row[] } | null>(null);
  const failure = returned ?? (sheet.error ? { title: 'The check didn’t finish', body: sheet.error, rows: [] } : null);
  const [taken, setTaken] = useState(false);

  const edited = () => {
    setFailure(null);
    sheet.setError(null);
  };
  const slugOk = ADDON_SLUG.test(slug);
  const isMain = slug === 'main';
  const exists = !isMain && (taken || existing.includes(slug));
  const keyNeeded = access === 'write' ? !rw : !ro;
  const ready = URL_START.test(url) && slugOk && !isMain && !(exists && !replace) && !keyNeeded && !checking;
  const keys = [rw ? 'RW' : null, ro ? 'RO' : null].filter((k): k is 'RW' | 'RO' => k !== null);

  const submit = async () => {
    setFailure(null);
    const input: TwentyConnectInput = { slug, url, keyRw: rw, keyRo: ro, access, replace };
    await sheet.run(async () => {
      const reply = await window.electronAPI.addons.twenty.connect(input);
      if (!reply.success) {
        setFailure({ title: 'The check didn’t finish', body: reply.error ?? `Couldn’t reach ${APP_NAME}’s add-on service.`, rows: [] });
        return;
      }
      if (!reply.result.ok) {
        const outcome = reply.result as Failed;
        if (outcome.reason === 'exists') setTaken(true);
        setFailure({ ...failureText(outcome, url), rows: checkRows(url, keys, outcome) });
        return;
      }
      void reloadTwenty();
      onClose();
    });
  };

  const rows = checking ? checkRows(url, keys, 'running') : (failure?.rows ?? []);
  return (
    <Sheet
      open
      onClose={onClose}
      busy={checking}
      titleId="twenty-connect-title"
      title={replacing ? `Connect ${entryName('twenty', replacing.slug)} again` : 'Connect a hosted Twenty workspace'}
      {...connectSheetFrame(onChangeWay, checking)}
      actions={
        <SheetConfirmActions
          busy={checking}
          onCancel={onClose}
          confirmLabel={checking ? 'Checking…' : replace ? 'Check and replace' : 'Check and connect'}
          confirmDisabled={!ready}
          onConfirm={() => void submit()}
        />
      }
    >
      <p className="wb-sheet-lede">
        {replacing
          ? `${APP_NAME} can’t show the keys this workspace has, so enter each key you want it to keep. To add a read-only key, create one in Twenty under Settings, then the API section, with a role that can only read records. Address and name stay as they are.`
          : 'In Twenty, open Settings, then the API section, and create a key. Give it a role that can read and write records. A second key with a read-only role is optional; unattended runs need it.'}
      </p>
      <Field label="Twenty address" htmlFor="twenty-connect-url" hint="The instance address. The key picks the workspace.">
        <Input
          id="twenty-connect-url"
          value={url}
          placeholder="https://crm.example.com"
          disabled={checking}
          readOnly={replacing !== undefined}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setUrl(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <Field
        label="Name"
        htmlFor="twenty-connect-slug"
        hint={
          isMain ? (
            `crm-main is ${THIS_HOST}’s Twenty. Pick another name.`
          ) : slug && !slugOk ? (
            <span className="text-danger">{ADDON_SLUG_RULE}</span>
          ) : exists ? (
            <span className="text-danger">
              {`${entryName('twenty', slug)} already exists. `}
              {replace ? null : (
                <button type="button" className="cursor-pointer text-brand hover:underline" onClick={() => setReplace(true)}>
                  Replace it
                </button>
              )}
            </span>
          ) : (
            `Agents see this workspace as ${entryName('twenty', slug || '…')}.`
          )
        }
      >
        <Input
          id="twenty-connect-slug"
          className="font-mono" aria-invalid={Boolean(isMain || (slug && !slugOk))}
          value={slug}
          disabled={checking}
          readOnly={replacing !== undefined}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setSlug(e.target.value.trim());
            setReplace(false);
            setTaken(false);
            edited();
          }}
        />
      </Field>
      <Field label="Read-write API key" htmlFor="twenty-connect-rw">
        <Input
          id="twenty-connect-rw"
          type="password"
          className="font-mono"
          value={rw}
          disabled={checking}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setRw(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <Field
        label="Read-only API key (optional)"
        htmlFor="twenty-connect-ro"
        hint="Without it, scheduled tasks and other unattended runs don’t get this workspace."
      >
        <Input
          id="twenty-connect-ro"
          type="password"
          className="font-mono"
          value={ro}
          disabled={checking}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setRo(e.target.value.trim());
            edited();
          }}
        />
      </Field>
      <AccessRadios
        name="twenty-connect-access"
        className="mb-3.5"
        value={access}
        help={TWENTY_CONNECT_ACCESS_HELP}
        disabled={checking}
        hint={
          keyNeeded && (rw || ro) ? (
            <span className="text-danger">
              {access === 'write'
                ? 'Make changes needs the read-write key.'
                : 'Look things up needs the read-only key.'}
            </span>
          ) : undefined
        }
        onChange={(value) => {
          setAccess(value);
          edited();
        }}
      />
      <p className="mb-3 text-xs text-fg-faint">
        {APP_NAME} passes the keys to the agent stack, which checks each one with Twenty before saving. {APP_NAME}{' '}
        doesn’t keep a copy.
      </p>
      {rows.length ? (
        <ul aria-live="polite" className="mb-3 flex flex-col gap-1 text-xs">
          {rows.map((row) => (
            <li key={row.text} className={row.look === 'pending' ? 'text-fg-faint' : 'text-fg'}>
              {`${row.look === 'done' ? '✓ ' : row.look === 'fail' ? '× ' : ''}${row.text}`}
            </li>
          ))}
        </ul>
      ) : null}
      {failure ? (
        <Callout variant="destructive" className="flex flex-col gap-1">
          <p className="font-semibold text-danger">{failure.title}</p>
          <p>{failure.body}</p>
          <p className="text-xs text-fg-muted">Nothing was saved.</p>
        </Callout>
      ) : null}
    </Sheet>
  );
};

/** Mounts the form only while open, so closing the sheet drops everything typed, keys included. */
export const TwentyConnectSheet: React.FC<{
  open: boolean;
  /** The workspace names already in use, without `crm-`. */
  existing: string[];
  /** Set to connect a workspace again under the same name, replacing its keys. */
  replacing?: ReplacingWorkspace;
  onClose(): void;
  /** Set when the store's Get opened this as its second step: back to the choice of ways. */
  onChangeWay?(): void;
}> = ({ open, ...rest }) => (open ? <ConnectForm {...rest} /> : null);
