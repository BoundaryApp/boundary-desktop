import React, { useState } from 'react';
import { Callout } from '@boundaryapp/ui/alert';
import { Button } from '@boundaryapp/ui/button';
import { Pill } from '@boundaryapp/ui/badge';
import { Segmented } from '@boundaryapp/ui/segmented';
import { Sheet, SheetConfirmActions } from '@boundaryapp/ui/sheet';
import { useSheetAction } from '@boundaryapp/ui/use-sheet-action';
import type { AddonListing, TwentyAccess, TwentyWorkspace } from '../../../shared/types/addons';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Panel } from './AddonPanel';
import { ACCESS_LABEL, keysText, listingPort, OWNER_PASSWORD_COPIED } from './addonCopy';
import { agentName, changeTwentyAccess, openLocalTwenty, reloadTwenty } from './useTwenty';
import { AddonFromYourCircles, ofAddon, SharedWithCircles, TWENTY_WORDS, usedSlugs, type WorkspaceKeys } from './SharedServices';
import { useSharedServices } from './useSharedServices';
import { lineFromIpc } from './addonPageActions';
import { LOCAL_TWENTY_SERVICE, twentyServiceId } from '@boundary/circles/shared';
import { THIS_HOST } from '../thisHost';

const ACCESS_ORDER: TwentyAccess[] = ['read', 'write'];

/** What agents may do with one workspace. Unchecked choices that lack a key stay disabled. */
const AccessSwitch: React.FC<{
  value: TwentyAccess;
  onChange(next: TwentyAccess): void;
  missing?: Partial<Record<TwentyAccess, string>>;
  disabled?: boolean;
}> = ({ value, onChange, missing = {}, disabled }) => (
  <Segmented
    size="sm"
    aria-label="What agents may do"
    value={value}
    disabled={disabled}
    options={ACCESS_ORDER.map((access) => ({
      value: access,
      label: ACCESS_LABEL[access],
      disabled: Boolean(missing[access]),
      title: missing[access],
    }))}
    onChange={(next) => {
      if (next !== value) onChange(next);
    }}
  />
);

const MonoName: React.FC<{ workspace: TwentyWorkspace }> = ({ workspace }) => (
  <span className="font-mono text-2xs font-normal text-fg-muted">{agentName(workspace)}</span>
);

const Row: React.FC<{
  label: string;
  workspace: TwentyWorkspace;
  pill?: React.ReactNode;
  detail: string;
  control?: React.ReactNode;
  children: React.ReactNode;
}> = ({ label, workspace, pill, detail, control, children }) => (
  <li
    aria-label={`${label} ${agentName(workspace)}`}
    className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0 first:pt-0"
  >
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-ui font-medium text-fg">
          {label}
          <MonoName workspace={workspace} />
          {pill}
        </span>
        <span className="text-xs text-fg-faint">{detail}</span>
      </div>
      {control}
    </div>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-fg-muted">{children}</div>
  </li>
);

/**
 * Where one workspace is shared, a line per Circle, **Share with a Circle…** and its sheet. Shows
 * nothing while Circles has no Circles.
 */
const Sharing: React.FC<{
  service: string;
  /** What agents see the workspace as; left out for this Mac's Twenty. */
  workspace?: string;
  keys?: WorkspaceKeys;
  onAddKey?: () => void;
  onMakeKey?: () => void;
}> = ({ service, workspace, keys, onAddKey, onMakeKey }) => (
  <SharedWithCircles service={service} words={TWENTY_WORDS} workspace={workspace} keys={keys} onAddKey={onAddKey} onMakeKey={onMakeKey} />
);

const LocalRow: React.FC<{
  listing: AddonListing;
  workspace: TwentyWorkspace;
  onTurnOn(): void;
  canTurnOn: boolean;
  turnOnLabel: string;
}> = ({
  listing,
  workspace,
  onTurnOn,
  canTurnOn,
  turnOnLabel,
}) => {
  const on = listing.installed;
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const port = listingPort(listing);

  const setAccess = async (access: TwentyAccess) => {
    setError(await changeTwentyAccess(() => window.electronAPI.addons.twenty.setAccess(workspace.slug, access)));
  };
  const copyPassword = async () => {
    const problem = await lineFromIpc(() => window.electronAPI.addons.twenty.copyPassword(), 'Couldn’t copy the password.');
    setError(problem);
    setNote(problem ? null : OWNER_PASSWORD_COPIED);
  };

  return (
    <Row
      label={`On ${THIS_HOST}`}
      workspace={workspace}
      pill={on ? null : <Pill>Off</Pill>}
      detail={
        on
          ? `localhost:${port} · ${listing.entry.services.length} containers · data stays on ${THIS_HOST}`
          : `Containers stopped. Its data stays on ${THIS_HOST}.`
      }
      control={
        on ? (
          workspace.skippedReason ? null : (
            <AccessSwitch value={workspace.access} onChange={(next) => void setAccess(next)} />
          )
        ) : null
      }
    >
      {on ? (
        <>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => void openLocalTwenty().then((line) => setNote(line))}
          >
            Open Twenty
          </Button>
          <span>Opens signed in as its owner</span>
          <span className="ml-auto flex flex-wrap items-center gap-1.5">
            Another browser or device?
            <span className="font-mono">{listing.entry.account?.username}</span>
            <button type="button" className="cursor-pointer text-brand hover:underline" onClick={() => void copyPassword()}>
              Copy password
            </button>
          </span>
          {workspace.skippedReason ? <span className="w-full text-warn">{workspace.skippedReason}</span> : null}
          <Sharing service={LOCAL_TWENTY_SERVICE} />
        </>
      ) : (
        <Button type="button" size="sm" disabled={!canTurnOn} onClick={onTurnOn}>
          {turnOnLabel}
        </Button>
      )}
      {note ? <span className="w-full">{note}</span> : null}
      {error ? <span className="w-full text-danger">{error}</span> : null}
    </Row>
  );
};

const HostedRow: React.FC<{
  workspace: TwentyWorkspace;
  onDisconnect(): void;
  onAddKey?: () => void;
  /** Opens the sheet that makes a read-only key from the owner's sign-in. */
  onMakeKey?: () => void;
}> = ({ workspace, onDisconnect, onAddKey, onMakeKey }) => {
  const [error, setError] = useState<string | null>(null);

  const setAccess = async (access: TwentyAccess) => {
    setError(await changeTwentyAccess(() => window.electronAPI.addons.twenty.setAccess(workspace.slug, access)));
  };
  const open = async () => {
    const target = workspace.workspaceUrl || workspace.url;
    setError(await lineFromIpc(() => window.electronAPI.urls.openUrl(target), 'Couldn’t open the workspace.'));
  };

  return (
    <Row
      label="Hosted"
      workspace={workspace}
      detail={`${workspace.url} · ${keysText(workspace)}`}
      control={
        workspace.skippedReason ? null : (
          <AccessSwitch
            value={workspace.access}
            onChange={(next) => void setAccess(next)}
            missing={{
              read: workspace.hasReadKey ? undefined : 'Add a read-only key first',
              write: workspace.hasWriteKey ? undefined : 'Add a read-write key first',
            }}
          />
        )
      }
    >
      <Button type="button" size="sm" variant="secondary" onClick={() => void open()}>
        Open Twenty
      </Button>
      {workspace.skippedReason ? (
        <span className="text-warn">{workspace.skippedReason}</span>
      ) : (
        <span>
          {workspace.access === 'read'
            ? 'Limits depend on the role you gave the read-only key in Twenty.'
            : 'Agents can do what the read-write key’s role allows.'}
        </span>
      )}
      {onMakeKey && !workspace.skippedReason && workspace.hasWriteKey && !workspace.hasReadKey ? (
        <button type="button" className="cursor-pointer text-brand hover:underline" onClick={onMakeKey}>
          Make a read-only key…
        </button>
      ) : null}
      <button type="button" className="ml-auto cursor-pointer text-brand hover:underline" onClick={onDisconnect}>
        Disconnect
      </button>
      {error ? <span className="w-full text-danger">{error}</span> : null}
      {workspace.skippedReason ? null : (
        <Sharing
          service={twentyServiceId(workspace.slug)}
          workspace={agentName(workspace)}
          keys={{ hasReadKey: workspace.hasReadKey, hasWriteKey: workspace.hasWriteKey }}
          onAddKey={onAddKey}
          onMakeKey={onMakeKey}
        />
      )}
    </Row>
  );
};

const DisconnectSheet: React.FC<{
  workspace: TwentyWorkspace | null;
  last: boolean;
  onClose(): void;
}> = ({ workspace, last, onClose }) => {
  const { busy, error, setError, run, dismiss } = useSheetAction();
  const { sharing } = useSharedServices();
  if (!workspace) return null;
  const name = agentName(workspace);
  // Its offer would stay in those Circles with no row to stop it from.
  const sharedIn = sharing
    .filter((circle) => circle.offer && circle.service === twentyServiceId(workspace.slug))
    .map((circle) => circle.circleName);

  const close = () => dismiss(onClose);
  const confirm = async () => {
    const problem = await run(() =>
      lineFromIpc(() => window.electronAPI.addons.twenty.disconnect(workspace.slug), `Couldn’t disconnect ${name}.`)
    );
    void reloadTwenty();
    if (problem) setError(problem);
    else onClose();
  };

  return (
    <Sheet
      open
      onClose={close}
      busy={busy}
      titleId="twenty-disconnect-title"
      title={`Disconnect ${name}?`}
      error={error}
      actions={
        <SheetConfirmActions
          busy={busy}
          tone="danger"
          onCancel={close}
          confirmLabel={busy ? 'Disconnecting…' : 'Disconnect'}
          confirmDisabled={sharedIn.length > 0}
          onConfirm={() => void confirm()}
        />
      }
    >
      {sharedIn.length ? (
        <Callout variant="warn">{`${name} is shared with ${sharedIn.join(', ')}. Stop sharing it there first.`}</Callout>
      ) : null}
      <p className="wb-sheet-lede">
        {`Agents lose this workspace after the next assistant restart. The workspace and its records stay in Twenty. ${APP_NAME} forgets the keys; revoke them in Twenty if you no longer need them.${last ? ' Twenty CRM then has nothing connected.' : ''}`}
      </p>
    </Sheet>
  );
};

/** Each workspace the agents can reach, with what they may do in it. */
export const TwentyWorkspaces: React.FC<{
  listing: AddonListing;
  workspaces: TwentyWorkspace[];
  onConnect(): void;
  /** Starts the install, which brings back a local workspace that was turned off. */
  onTurnOn(): void;
  /** False while Turn on can't run, as when the add-on doesn't fit. */
  canTurnOn?: boolean;
  turnOnLabel?: string;
  /** Shown when nothing runs here yet; opens the install choices. */
  onRunHere?: () => void;
  /** Opens the connect sheet to connect a workspace again with another key. */
  onAddKey?: (workspace: TwentyWorkspace) => void;
  /** Opens the sheet that makes a workspace's read-only key from the owner's sign-in. */
  onMakeKey?: (workspace: TwentyWorkspace) => void;
}> = ({ listing, workspaces, onConnect, onTurnOn, canTurnOn = true, turnOnLabel = 'Turn on', onRunHere, onAddKey, onMakeKey }) => {
  const [leaving, setLeaving] = useState<TwentyWorkspace | null>(null);
  const { offered } = useSharedServices();
  const fromCircles = usedSlugs(ofAddon(offered, 'twenty'));
  const hosted = workspaces.filter((w) => !w.local && !fromCircles.has(w.slug));
  const local = workspaces.find((w) => w.local);
  return (
    <>
    <Panel title="Workspaces" lead="Each one is a set of tools your default and browser agents can use, named as shown.">
      {workspaces.length ? (
        <ul className="flex flex-col">
          {local ? <LocalRow listing={listing} workspace={local} {...{ onTurnOn, canTurnOn, turnOnLabel }} /> : null}
          {hosted.map((workspace) => (
            <HostedRow
              key={workspace.slug}
              workspace={workspace}
              onDisconnect={() => setLeaving(workspace)}
              onAddKey={onAddKey ? () => onAddKey(workspace) : undefined}
              onMakeKey={onMakeKey ? () => onMakeKey(workspace) : undefined}
            />
          ))}
        </ul>
      ) : null}
      <div className="mt-1 flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="secondary" onClick={onConnect}>
          Connect a hosted workspace
        </Button>
        {!local && onRunHere ? (
          <Button type="button" size="sm" variant="secondary" onClick={onRunHere}>
            Also run Twenty on {THIS_HOST}
          </Button>
        ) : null}
      </div>
      <DisconnectSheet workspace={leaving} last={!local && hosted.length === 1} onClose={() => setLeaving(null)} />
    </Panel>
    <TwentyFromYourCircles workspaces={workspaces} />
    </>
  );
};

/**
 * Workspaces others share with this user. The page shows it on its own when nothing is set up
 * here yet, so a member can use a shared Twenty without one of their own.
 */
export const TwentyFromYourCircles: React.FC<{ workspaces: TwentyWorkspace[] }> = ({ workspaces }) => (
  <AddonFromYourCircles words={TWENTY_WORDS} accessOf={(slug) => workspaces.find((w) => w.slug === slug)?.access ?? null} />
);
