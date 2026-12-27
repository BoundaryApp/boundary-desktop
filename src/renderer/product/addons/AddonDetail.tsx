import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Callout } from '../../components/ui/alert';
import type { AddonId, AddonListing, TwentyAccess, TwentyWorkspace } from '../../../shared/types/addons';
import { addonPill, engineDown, inProgress, LEFTOVER_TITLE } from './addonCopy';
import { ActualDetail } from './ActualDetail';
import { BitwardenDetail } from './BitwardenDetail';
import { EmailDetail } from './EmailDetail';
import { EmailAliasDetail } from './EmailAliasDetail';
import { VikunjaDetail, openVikunja } from './VikunjaDetail';
import { BuiltinAddonDetail } from './BuiltinAddonDetail';
import { ADDON_CAPABILITIES, canMakeRoom } from './addonCapabilities';
import { openBuiltinAddon } from './useStoreItems';
import {
  AddonHeading,
  AddonSwitchPanel,
  FitOrStackDown,
  RemoveDataSheet,
  ToolsAndUpdates,
  WhatItRuns,
} from './AddonDetailParts';
import { callIpc, switchAddon, useAddonActions } from './addonPageActions';
import { Panel } from './AddonPanel';
import { StoppedAddonCallout } from './AddonStoppedAlert';
import { PendingRestartBar } from './PendingRestartBar';
import { TwentyConnectSheet } from './TwentyConnectSheet';
import { TwentyReadKeySheet } from './TwentyReadKeySheet';
import { TwentyMoveSteps } from './TwentyMoveSteps';
import { TwentySetupPaths } from './TwentySetupPaths';
import { TwentyFromYourCircles, TwentyWorkspaces } from './TwentyWorkspaces';
import { useRereadSharedServices } from './useSharedServices';
import { clearAddonPageRequest } from './addonNavigation';
import { startAddonInstall, useAddonInstall, useAddonListing } from './useAddons';
import { useRestartWhenIdle } from '../assistantRestart';
import {
  agentName,
  hostedOf,
  openLocalTwenty,
  reloadTwenty,
  useMoveStepsHidden,
  useTwentyReadError,
  useTwentyWorkspaces,
} from './useTwenty';
import { openActual } from './useActual';
import { THIS_HOST, THIS_HOST_TITLE } from '../thisHost';

/**
 * Opens the add-on in the browser through main: Twenty signed in, Actual at this Mac's server.
 * Resolves to a line to show, or null.
 */
export async function openAddon(listing: AddonListing): Promise<string | null> {
  const { id, name } = listing.entry;
  switch (ADDON_CAPABILITIES[id].opens) {
    case 'twenty':
      return openLocalTwenty();
    case 'actual':
      return openActual(null);
    case 'vikunja':
      return openVikunja();
    case 'builtin':
      return id === 'n8n' || id === 'lightrag' ? openBuiltinAddon(id, name) : null;
    case null:
      return null;
  }
}

type Dialog = 'off' | 'remove' | null;

/**
 * Containers of an install that didn't finish keep running and restart with the engine, so
 * the page offers to finish the install or remove them (the installer's undo).
 */
const Leftover: React.FC<{ listing: AddonListing }> = ({ listing }) => (
  <Callout variant="warn" className="flex flex-col gap-1">
    <h2 className="font-medium text-fg">{LEFTOVER_TITLE}</h2>
    <p>
      {`${listing.entry.name}’s containers are still running from an install that didn’t finish. They reserve engine memory and start again when the container engine restarts. Its data and downloads stay on ${THIS_HOST} either way.`}
    </p>
  </Callout>
);

interface DetailProps {
  id: AddonId;
  onBack(): void;
  onServices?(): void;
  onInstallStarted(): void;
}

/** The add-on's page: Actual's budgets, Bitwarden's or Email's accounts, Todo lists, n8n, LightRAG, or Twenty's workspaces. */
export const AddonDetail: React.FC<DetailProps> = (props) => {
  // What a link from a Circle asked for and no row took is dropped on leaving the page.
  useEffect(() => clearAddonPageRequest, []);
  return (
    <div data-addon={props.id} data-part="detail" className="contents">
      <AddonDetailPage {...props} />
    </div>
  );
};

const AddonDetailPage: React.FC<DetailProps> = (props) => {
  const Page = DETAIL_PAGES[props.id];
  return <Page {...props} />;
};

const TwentyDetail: React.FC<DetailProps> = ({ id, onBack, onServices, onInstallStarted }) => {
  const listing = useAddonListing(id);
  const installSnapshot = useAddonInstall(id);
  const workspaces = useTwentyWorkspaces();
  const readError = useTwentyReadError();
  const moveHidden = useMoveStepsHidden();
  const [dialog, setDialog] = useState<Dialog>(null);
  const { busy, error, act } = useAddonActions(id, reloadTwenty, () => setDialog(null));
  const [connecting, setConnecting] = useState(false);
  useRereadSharedServices();
  // A hosted workspace being connected again to add a key (ADR 0072 §4).
  const [replacing, setReplacing] = useState<{ slug: string; url: string; access: TwentyAccess } | null>(null);
  const [makingKey, setMakingKey] = useState<TwentyWorkspace | null>(null);
  const [runHere, setRunHere] = useState(false);
  // An install that makes room, waiting for agent work to finish (ADR 0055 §3).
  const [queued, setQueued] = useState<{ access?: TwentyAccess } | null>(null);
  useRestartWhenIdle(queued !== null, true, () => {
    const access = queued?.access;
    setQueued(null);
    startAddonInstall(id, access, true);
    onInstallStarted();
  });

  // Turning Twenty on or off renames the local workspace file, so read the files again.
  const installed = listing?.installed;
  const lastInstalled = useRef(installed);
  useEffect(() => {
    if (lastInstalled.current === installed) return;
    lastInstalled.current = installed;
    void reloadTwenty();
  }, [installed]);

  if (!listing) return null;

  const { entry, fit } = listing;
  const down = engineDown(listing);
  const running = inProgress(installSnapshot);
  const hosted = hostedOf(workspaces);
  const local = workspaces?.find((w) => w.local);
  const pill = addonPill(listing, installSnapshot, hosted.length);
  const makeRoom = canMakeRoom(listing);
  const canInstall = !down && (fit.verdict !== 'over' || makeRoom) && queued === null;
  const installLabel = makeRoom ? 'Make room and install' : 'Install';
  const leftover = listing.leftover && !listing.installed && !running;
  const hasWorkspaces = listing.installed || Boolean(workspaces?.length);
  const loaded = listing.installed || workspaces !== null || readError !== null;

  const start = (access?: TwentyAccess) => {
    startAddonInstall(id, access, makeRoom);
    onInstallStarted();
  };

  // Making room restarts the assistant, so it waits for agent work, as the restart bar does.
  const install = (access?: TwentyAccess) => {
    if (!makeRoom) return start(access);
    void window.electronAPI.addons
      .runningWork()
      .then((work) => (work.length ? setQueued({ access }) : start(access)))
      .catch(() => start(access));
  };

  const removeLeftover = () =>
    act(async () => {
      const result = await callIpc(() => window.electronAPI.addons.undo(id), `Couldn’t remove ${entry.name}’s containers.`);
      return typeof result === 'string' ? result : null;
    });

  const showPaths = loaded && !hasWorkspaces && !running && !leftover;

  return (
    <div className="flex flex-col gap-5">
      <AddonHeading
        entry={entry}
        pill={pill}
        running={running}
        onShowProgress={onInstallStarted}
        onBack={onBack}
        onServices={onServices}
      >
        {leftover ? (
          <>
            <Button type="button" disabled={!canInstall || busy} onClick={() => install()}>
              Try again
            </Button>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void removeLeftover()}>
              {busy ? 'Removing…' : 'Remove leftover containers'}
            </Button>
          </>
        ) : null}
      </AddonHeading>

      {error ? <Callout variant="destructive">{error}</Callout> : null}
      {readError ? <Callout variant="destructive">{`Couldn’t read Twenty’s workspaces: ${readError}`}</Callout> : null}

      {!running ? <PendingRestartBar /> : null}
      {queued ? (
        <Callout>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Agent work is running. {entry.name} installs when it finishes, after the container engine restarts.</span>
            <Button type="button" variant="secondary" size="sm" onClick={() => setQueued(null)}>
              Don’t wait
            </Button>
          </div>
        </Callout>
      ) : null}
      {showPaths ? (
        <TwentySetupPaths
          listing={listing}
          canInstall={canInstall}
          onConnect={() => setConnecting(true)}
          onInstall={install}
          installLabel={installLabel}
        />
      ) : null}

      <div className="grid items-start gap-4 lg:grid-cols-[1.4fr_1fr]">
        <div className="flex flex-col gap-4">
          {leftover ? <Leftover listing={listing} /> : null}
          {listing.installed && listing.stopped && !running ? <StoppedAddonCallout listing={listing} /> : null}
          {hasWorkspaces ? (
            <>
              <TwentyWorkspaces
                listing={listing}
                workspaces={workspaces ?? []}
                onConnect={() => setConnecting(true)}
                onTurnOn={() => install()}
                onRunHere={() => setRunHere(true)}
                onAddKey={(workspace) => {
                  setReplacing({ slug: workspace.slug, url: workspace.url, access: workspace.access });
                  setConnecting(true);
                }}
                onMakeKey={(workspace) => setMakingKey(workspace)}
              />
              {listing.installed && hosted.length && !moveHidden ? (
                <TwentyMoveSteps
                  hosted={hosted[0]!}
                  reserveMiB={entry.reserveMiB}
                  canRemove={listing.canRemoveData}
                  onTurnOff={() => setDialog('off')}
                  onRemove={() => setDialog('remove')}
                />
              ) : null}
              {listing.installed || local ? (
                <AddonSwitchPanel
                  listing={listing}
                  title={`${THIS_HOST_TITLE}’s Twenty`}
                  lead={
                    listing.installed
                      ? 'Turning it off stops its containers, and agents lose crm-main after the next assistant restart. Its data stays, so turning it on again picks up where you left off.'
                      : `Off. Its data is still on ${THIS_HOST}.`
                  }
                  locked={busy || running}
                  offOpen={dialog === 'off'}
                  busy={busy}
                  offTitleId="addon-off-title"
                  offTitle={`Turn off ${THIS_HOST}’s Twenty?`}
                  offText={`Its containers stop and agents lose crm-main after the next assistant restart.${
                    hosted.length ? ` Agents keep ${hosted.map(agentName).join(', ')}.` : ''
                  } Its data stays on ${THIS_HOST}, and turning it on again picks up where you left off.`}
                  onDialog={setDialog}
                  onTurnOff={() => void act(switchAddon(id, entry.name, false, () => undefined))}
                />
              ) : null}
              {!listing.installed && !local && runHere ? (
                <>
                  <TwentySetupPaths
                    listing={listing}
                    canInstall={canInstall}
                    onInstall={install}
                    installLabel={installLabel}
                  />
                  <FitOrStackDown listing={listing} down={down} />
                </>
              ) : null}
            </>
          ) : loaded ? (
            <>
              <TwentyFromYourCircles workspaces={[]} />
              <FitOrStackDown listing={listing} down={down} />
            </>
          ) : null}
        </div>
        <div className="flex flex-col gap-4">
          {hasWorkspaces && !listing.installed && !local ? (
            <Panel title={`On ${THIS_HOST}`}>
              <p className="text-xs leading-relaxed text-fg-muted">
                Nothing runs here for a hosted workspace. Your agents reach it over the internet with the API key.
              </p>
            </Panel>
          ) : (
            <WhatItRuns listing={listing} />
          )}
          <ToolsAndUpdates entry={entry} />
        </div>
      </div>

      {dialog === 'remove' ? (
        <RemoveDataSheet
          id={id}
          installed={listing.installed}
          title={`Remove ${THIS_HOST}’s Twenty and delete its data?`}
          images={{ downloadBytes: entry.downloadBytes, again: 'Installing again' }}
          onClose={() => setDialog(null)}
          onStarted={onInstallStarted}
        >
          {`${listing.installed ? 'Twenty turns off first. ' : ''}This deletes its database, attachments, owner account and the keys agents use for crm-main. It can’t be undone.${
            hosted.length ? ` ${hosted.map(agentName).join(', ')} stays connected.` : ''
          }`}
        </RemoveDataSheet>
      ) : null}

      {makingKey ? (
        <TwentyReadKeySheet
          slug={makingKey.slug}
          onClose={() => setMakingKey(null)}
          onPaste={() => {
            setReplacing({ slug: makingKey.slug, url: makingKey.url, access: makingKey.access });
            setMakingKey(null);
            setConnecting(true);
          }}
        />
      ) : null}
      <TwentyConnectSheet
        open={connecting}
        existing={(workspaces ?? []).map((w) => w.slug)}
        replacing={replacing ?? undefined}
        onClose={() => {
          setConnecting(false);
          setReplacing(null);
        }}
      />
    </div>
  );
};

const DETAIL_PAGES: Record<AddonId, React.FC<DetailProps>> = {
  twenty: TwentyDetail,
  actual: ActualDetail,
  bitwarden: BitwardenDetail,
  email: EmailDetail,
  vikunja: VikunjaDetail,
  n8n: (props) => <BuiltinAddonDetail {...props} id="n8n" />,
  lightrag: (props) => <BuiltinAddonDetail {...props} id="lightrag" />,
  'email-alias': EmailAliasDetail,
};
