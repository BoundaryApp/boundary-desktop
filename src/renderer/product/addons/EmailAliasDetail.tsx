import React, { useCallback, useState } from 'react';
import { Button } from '@boundaryapp/ui/button';
import type { AddonId, AliasAccount } from '../../../shared/types/addons';
import { errorText } from '../../../shared/utils/errorText';
import { AddonPageColumns, AddonPageTop, AddonSwitchPanel, RemoveDataSheet } from './AddonDetailParts';
import { addonPageState, lineFromIpc, switchAddon, useAddonActions, useRefreshOnOpen } from './addonPageActions';
import { Panel } from './AddonPanel';
import { EmailAliasAccounts } from './EmailAliasAccounts';
import { EmailAliasConnectSheet } from './EmailAliasConnectSheet';
import { reloadAddons, useAddonInstall, useAddonListing } from './useAddons';

// Email aliases (CR 0049 R1): the connected SimpleLogin and addy.io accounts and the aliases the
// Assistant made on them. The sign-up skill doesn't use aliases on its own until the stack ships
// CR 0049 R2, so the page says to ask for one.

const NEW_CHATS = 'Ask for an alias in a new chat, such as “Sign me up for example.com with an email alias.”';

type Dialog = 'off' | 'remove' | 'connect' | null;

export const EmailAliasDetail: React.FC<{
  id: AddonId;
  onBack(): void;
  onServices?(): void;
  onInstallStarted(): void;
}> = ({ onBack, onServices, onInstallStarted }) => {
  const listing = useAddonListing('email-alias');
  const install = useAddonInstall('email-alias');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [accounts, setAccounts] = useState<AliasAccount[] | null>(null);
  // Counts connects, so a replaced account's aliases are read again.
  const [connects, setConnects] = useState(0);
  const [readError, setReadError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    const read = async () => {
      try {
        setAccounts(await window.electronAPI.addons.alias.accounts());
        setReadError(null);
      } catch (e) {
        setReadError(errorText(e));
      }
    };
    await Promise.all([read(), reloadAddons()]);
  }, []);
  const { busy, error, note, setNote, act } = useAddonActions('email-alias', refresh, () => setDialog(null));
  useRefreshOnOpen(install, refresh);

  if (!listing) return null;
  const { entry, version } = listing;
  const { pill, running, down, on, canGet } = addonPageState(listing, install);
  const stored = Boolean(accounts?.length) || Boolean(listing.dataLeft);
  const locked = busy || running;

  const disconnect = (slug: string) =>
    act(async () => {
      const failure = await lineFromIpc(() => window.electronAPI.addons.alias.disconnect(slug), `Couldn’t disconnect ${slug}.`);
      if (!failure) setNote(`${slug} is disconnected. Its aliases stay on the service.`);
      return failure;
    });
  const turnOff = () =>
    act(switchAddon('email-alias', entry.name, false, () => setNote('Email aliases is off. Existing aliases keep forwarding mail.')));
  const turnOn = () => act(switchAddon('email-alias', entry.name, true, () => setNote(`Email aliases is on. ${NEW_CHATS}`)));

  return (
    <div className="flex flex-col gap-5">
      <AddonPageTop
        {...{ entry, version, pill, running, onBack, onServices, note }}
        error={error ?? readError}
        onShowProgress={onInstallStarted}
      />

      {!on && !stored && !running ? (
        <Panel
          title="A separate address for each site"
          lead="Connect a SimpleLogin or addy.io account. When you ask for an alias, the Assistant signs up with a new address that forwards to your mailbox, and you can turn it off later."
        >
          <div>
            <Button type="button" disabled={!canGet || locked} onClick={() => setDialog('connect')}>
              Connect an account
            </Button>
          </div>
        </Panel>
      ) : null}

      <AddonPageColumns
        listing={listing}
        down={down}
        onShowProgress={onInstallStarted}
        showStopped={on && listing.stopped && !running}
        showFit={!on && !stored && !running}
      >
        {on ? (
          <Panel
            title="Using an alias"
            lead="Ask for one when you want the Assistant to sign you up, such as “Sign me up for example.com with an email alias.” Otherwise it asks which address to use."
          />
        ) : null}
        {on || stored ? (
          <EmailAliasAccounts
            key={connects}
            accounts={accounts}
            busy={locked}
            onDisconnect={(slug) => void disconnect(slug)}
            onConnect={on ? () => setDialog('connect') : undefined}
          />
        ) : null}
        {on || stored ? (
          <AddonSwitchPanel
            listing={listing}
            title="Email aliases"
            lead={
              on
                ? 'Turning it off takes the alias tools away from the Assistant. Existing aliases keep forwarding mail.'
                : 'Off. Your accounts stay connected, and existing aliases keep forwarding mail.'
            }
            locked={locked}
            canTurnOn={canGet}
            offOpen={dialog === 'off'}
            busy={busy}
            offTitleId="alias-off-title"
            offTitle="Turn off Email aliases?"
            offText="Chats you start afterwards don’t get the alias tools. Your accounts stay connected, and existing aliases keep forwarding mail."
            onDialog={setDialog}
            onTurnOff={() => void turnOff()}
            onTurnOn={() => void turnOn()}
          />
        ) : null}
      </AddonPageColumns>

      {dialog === 'remove' ? (
        <RemoveDataSheet
          id="email-alias"
          installed={on}
          title="Remove Email aliases and its accounts?"
          onClose={() => setDialog(null)}
          onStarted={onInstallStarted}
        >
          The stack deletes the connected accounts and their API keys. The aliases stay on SimpleLogin or addy.io and keep
          forwarding mail. Turn off any you don’t want first.
        </RemoveDataSheet>
      ) : null}

      <EmailAliasConnectSheet
        open={dialog === 'connect'}
        first={!on}
        onClose={() => setDialog(null)}
        onSaved={() => {
          setConnects((n) => n + 1);
          void refresh();
        }}
        onConnected={(slug) => {
          setDialog(null);
          setConnects((n) => n + 1);
          setNote(`${slug} is connected. ${NEW_CHATS}`);
          void refresh();
        }}
      />
    </div>
  );
};
