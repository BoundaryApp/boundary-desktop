import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '@boundaryapp/ui/button';
import type { AddonId, VikunjaStoreView } from '../../../shared/types/addons';
import { AddonPageColumns, AddonPageTop, AddonSwitchPanel, GetPanel, RemoveDataSheet } from './AddonDetailParts';
import { addonPageState, lineFromIpc, switchAddon, useAddonActions, useRefreshOnOpen } from './addonPageActions';
import { Panel } from './AddonPanel';
import { addonPill, PASSWORD_COPIED } from './addonCopy';
import { reloadAddons, startAddonInstall, useAddonInstall, useAddonListing } from './useAddons';
import { useAddonGet } from './useAddonGet';
import { VikunjaConnectSheet } from './VikunjaConnectSheet';
import { VikunjaStores } from './VikunjaStores';
import { AddonFromYourCircles, shareWordsOf } from './SharedServices';
import { THIS_HOST } from '../thisHost';

// Todo lists (Vikunja, CR 0032): Get turns it on through `addon.sh enable`, which also creates the
// account and the agents' tokens. Open goes to the web app, already signed in. Copy password is
// for another browser or device; main copies it and the renderer only ever sees the username.

const NEW_CHATS = 'Chats you start now can use it.';

/**
 * Opens the signed-in web app, or with `slug` a remote list store's address. Resolves to a line to
 * show, or null.
 */
export function openVikunja(slug?: string): Promise<string | null> {
  return lineFromIpc(
    () => (slug && slug !== 'main' ? window.electronAPI.addons.vikunja.open(slug) : window.electronAPI.addons.vikunja.open()),
    'Couldn’t open Todo lists.'
  );
}

const refresh = async (): Promise<void> => {
  await reloadAddons();
};

type Dialog = 'off' | 'remove' | 'connect' | null;

/** The list stores on a stack that has them, read again after each change. Empty elsewhere. */
function useVikunjaStores(enabled: boolean): { stores: VikunjaStoreView[]; reload(): Promise<void> } {
  const [stores, setStores] = useState<VikunjaStoreView[]>([]);
  const reload = useCallback(async () => {
    if (!enabled) {
      setStores([]);
      return;
    }
    try {
      setStores(await window.electronAPI.addons.vikunja.instances());
    } catch {
      setStores([]);
    }
  }, [enabled]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { stores, reload };
}

export const VikunjaDetail: React.FC<{
  id: AddonId;
  onBack(): void;
  onServices?(): void;
  onInstallStarted(): void;
}> = ({ onBack, onServices, onInstallStarted }) => {
  const listing = useAddonListing('vikunja');
  const install = useAddonInstall('vikunja');
  const [dialog, setDialog] = useState<Dialog>(null);
  const { busy, error, note, setNote, act } = useAddonActions('vikunja', refresh, () => setDialog(null));
  useRefreshOnOpen(install, refresh);
  const get = useAddonGet('vikunja', onInstallStarted);
  const [account, setAccount] = useState<{ username: string } | null>(null);
  const live = Boolean(listing?.installed && !listing.stopped);
  const listStores = Boolean(listing?.listStores);
  const { stores, reload: reloadStores } = useVikunjaStores(listStores);
  useEffect(() => {
    if (!live) {
      setAccount(null);
      return;
    }
    let current = true;
    void window.electronAPI.addons.vikunja
      .account()
      .then((next) => {
        if (current) setAccount(next);
      })
      .catch(() => {
        if (current) setAccount(null);
      });
    return () => {
      current = false;
    };
  }, [live]);

  if (!listing) return null;
  const { entry, version } = listing;
  const words = shareWordsOf(entry);
  const state = addonPageState(listing, install);
  const { running, down, on, canGet } = state;
  const dataLeft = Boolean(listing.dataLeft);
  const remoteOnly = Boolean(listing.remoteOnly);
  const remotes = stores.filter((s) => !s.local).length;
  // Used only through list stores elsewhere, it reads as connected, as a hosted Twenty does.
  const pill = remoteOnly ? addonPill(listing, install, remotes) : state.pill;

  const open = (slug?: string) => act(() => openVikunja(slug));
  const disconnect = (slug: string) =>
    act(async () => {
      const failure = await lineFromIpc(() => window.electronAPI.addons.vikunja.disconnect(slug), `Couldn’t disconnect ${slug}.`);
      if (!failure) setNote(`${slug} is disconnected. Its lists stay on that server.`);
      await reloadStores();
      await refresh();
      return failure;
    });
  // Remote only: this Mac's server starts with Get's progress, or Turn on when its lists are still here.
  const runHere = () => {
    if (dataLeft) {
      void act(switchAddon('vikunja', entry.name, true, () => setNote(`Vikunja on ${THIS_HOST} is on. ${NEW_CHATS}`)));
      return;
    }
    startAddonInstall('vikunja');
    onInstallStarted();
  };
  const copyPassword = () =>
    act(async () => {
      const failure = await lineFromIpc(() => window.electronAPI.addons.vikunja.copyPassword(), 'Couldn’t copy the password.');
      if (!failure) setNote(PASSWORD_COPIED);
      return failure;
    });
  const turnOff = () =>
    act(
      switchAddon('vikunja', entry.name, false, () =>
        setNote(
          remotes
            ? `Vikunja on ${THIS_HOST} is off. Your other list stores stay connected.`
            : `Todo lists is off. Your lists stay on ${THIS_HOST}.`
        )
      )
    );
  const copyLine = account ? (
    <span className="ml-auto flex flex-wrap items-center gap-1.5">
      Another browser or device?
      <span className="font-mono">{account.username}</span>
      <button
        type="button"
        className="cursor-pointer text-brand hover:underline"
        disabled={busy || running}
        onClick={() => void copyPassword()}
      >
        Copy password
      </button>
    </span>
  ) : null;
  const turnOn = () => act(switchAddon('vikunja', entry.name, true, () => setNote(`Todo lists is on. ${NEW_CHATS}`)));

  return (
    <div className="flex flex-col gap-5">
      <AddonPageTop {...{ entry, version, pill, running, onBack, onServices, error, note }} onShowProgress={onInstallStarted} />

      {!on && !dataLeft && !running && !remoteOnly ? (
        <GetPanel
          get={get}
          title="Todo lists you and your agents share"
          lead={`Vikunja runs on ${THIS_HOST}, with its data in the shared database. Agents add, update and check off tasks; you use the web app, already signed in.`}
          disabled={busy}
        >
          <p className="text-xs text-fg-muted">
            Lists from another install don’t move on their own. Export them from that install’s web app, then import them
            here.
          </p>
        </GetPanel>
      ) : null}

      <AddonPageColumns
        listing={listing}
        down={down}
        onShowProgress={onInstallStarted}
        showStopped={on && listing.stopped && !running}
        showFit={!on && !dataLeft && !running}
      >

          {listStores && (on || remoteOnly || remotes > 0) ? (
            <VikunjaStores
              stores={stores.filter((s) => !s.local || (on && !listing.stopped))}
              busy={busy || running}
              onOpen={(slug) => void open(slug)}
              onDisconnect={(slug) => void disconnect(slug)}
              onConnect={() => setDialog('connect')}
              localExtra={copyLine}
              words={words}
            />
          ) : null}

          {!listStores && on && !listing.stopped ? (
            <Panel title="Your lists" lead={`The web app opens in your browser, signed in to ${THIS_HOST}’s account.`}>
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-muted">
                <Button type="button" size="sm" disabled={busy || running} onClick={() => void open()}>
                  Open todo lists
                </Button>
                {copyLine}
              </div>
              {account ? (
                <p className="text-xs text-fg-muted">
                  Open todo lists signs in with this password. If you change it in Vikunja, Open stops signing you in.
                </p>
              ) : null}
            </Panel>
          ) : null}

          {on || dataLeft || remoteOnly ? (
            <AddonSwitchPanel
              listing={listing}
              title={`Todo lists on ${THIS_HOST}`}
              lead={
                on
                  ? remotes
                    ? 'Turning it off stops Vikunja here. Your other list stores stay connected.'
                    : 'Turning it off stops Vikunja. Your lists stay and come back when you turn it on.'
                  : remoteOnly
                    ? dataLeft
                      ? `Off. Agents use your other list stores. Your lists from before are still on ${THIS_HOST}.`
                      : 'Off. Agents use your other list stores.'
                    : `Off. Your lists are still on ${THIS_HOST}.`
              }
              actions={
                remoteOnly ? (
                  <Button type="button" disabled={busy || running || !canGet} onClick={runHere}>
                    Run on {THIS_HOST}
                  </Button>
                ) : undefined
              }
              locked={busy || running}
              canTurnOn={canGet}
              offOpen={dialog === 'off'}
              busy={busy}
              offTitleId="vikunja-off-title"
              offTitle="Turn off Todo lists?"
              offText={
                remotes
                  ? `Vikunja on ${THIS_HOST} stops. Your other list stores stay connected.`
                  : 'Vikunja stops and chats you start afterwards don’t get the todo tools. Your lists stay in the database.'
              }
              onDialog={setDialog}
              onTurnOff={() => void turnOff()}
              onTurnOn={remoteOnly ? undefined : () => void turnOn()}
            />
          ) : null}

          {words ? <AddonFromYourCircles words={words} /> : null}
      </AddonPageColumns>

      {dialog === 'remove' ? (
        <RemoveDataSheet
          id="vikunja"
          installed={on}
          title="Remove Todo lists and delete every list?"
          onClose={() => setDialog(null)}
          onStarted={onInstallStarted}
        >
          The stack stops Todo lists, then deletes every list, task and comment, the vikunja database schema and the
          attachments. To keep your lists, export them first from the web app under Settings → Export.
          {remotes ? ' Connections to your other list stores are removed too. Their lists stay on those servers.' : null}
        </RemoveDataSheet>
      ) : null}

      <VikunjaConnectSheet
        open={dialog === 'connect'}
        preset={{ slug: '' }}
        onClose={() => setDialog(null)}
        onConnected={(slug) => {
          setDialog(null);
          setNote(`${slug} is connected. ${NEW_CHATS}`);
          void reloadStores();
          void refresh();
        }}
      />
    </div>
  );
};
