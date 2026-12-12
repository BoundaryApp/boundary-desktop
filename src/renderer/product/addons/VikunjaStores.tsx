import React, { useState } from 'react';
import { Button } from '../../components/ui/button';
import type { VikunjaStoreView } from '../../../shared/types/addons';
import { ConfirmSheet } from './AddonDetailParts';
import { Panel } from './AddonPanel';
import { VIKUNJA_ACCESS_LABEL } from './addonCopy';
import { SharedWithCircles, type ShareWords } from './SharedServices';
import { serviceIdOf } from '@boundary/circles/shared';

// Todo lists' list stores (CR 0051 R1): this Mac's server (`main`) and each Vikunja reached by
// URL. Agents see each under its entry, the manifest's `mcp.instances.name` with the store's slug.

const Row: React.FC<{ store: VikunjaStoreView; label: string; detail: string; words: ShareWords | null; children: React.ReactNode }> = ({
  store,
  label,
  detail,
  words,
  children,
}) => (
  <li
    aria-label={`${label} ${store.entry}`}
    className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0 first:pt-0"
  >
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="flex items-center gap-2 text-ui font-medium text-fg">
        {label}
        <span className="font-mono text-2xs font-normal text-fg-muted">{store.entry}</span>
      </span>
      <span className="text-xs text-fg-faint">{detail}</span>
    </div>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-fg-muted">{children}</div>
    {words ? (
      <SharedWithCircles
        className="flex flex-col items-start gap-1.5 text-xs text-fg-muted"
        service={serviceIdOf(words.addon, store.slug)}
        words={words}
        workspace={store.entry}
        ownAccess={store.access}
      />
    ) : null}
  </li>
);

export const VikunjaStores: React.FC<{
  stores: VikunjaStoreView[];
  busy: boolean;
  onOpen(slug: string): void;
  onDisconnect(slug: string): void;
  onConnect(): void;
  /** Shown in this Mac's row beside Open, such as the account and Copy password. */
  localExtra?: React.ReactNode;
  /** Set while the stack can share list stores (ADR 0076). */
  words?: ShareWords | null;
}> = ({ stores, busy, onOpen, onDisconnect, onConnect, localExtra, words = null }) => {
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <Panel title="List stores" lead="Agents use every list store here. Each one is a Vikunja server.">
      {stores.length ? (
        <ul aria-label="List stores" className="flex flex-col">
          {stores.map((store) =>
            store.local ? (
              <Row key={store.slug} store={store} label="On this Mac" detail="The web app opens in your browser, signed in." words={words}>
                <Button type="button" size="sm" disabled={busy} onClick={() => onOpen(store.slug)}>
                  Open todo lists
                </Button>
                {localExtra}
              </Row>
            ) : (
              <Row
                key={store.slug}
                store={store}
                label={store.slug}
                detail={`${store.host} · ${VIKUNJA_ACCESS_LABEL[store.access]}`}
                words={words}
              >
                <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => onOpen(store.slug)}>
                  Open
                </Button>
                <button
                  type="button"
                  className="cursor-pointer text-danger hover:underline"
                  disabled={busy}
                  onClick={() => setConfirm(store.slug)}
                >
                  Disconnect…
                </button>
              </Row>
            )
          )}
        </ul>
      ) : null}
      <div>
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onConnect}>
          Connect a list store
        </Button>
      </div>
      <ConfirmSheet
        open={confirm !== null}
        busy={busy}
        titleId="vikunja-disconnect-title"
        title={`Disconnect ${confirm ?? ''}?`}
        confirmLabel="Disconnect"
        busyLabel="Disconnecting…"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm) onDisconnect(confirm);
          setConfirm(null);
        }}
      >
        {`Disconnect ${confirm ?? ''}? Agents stop using these lists. The lists stay on that server.`}
      </ConfirmSheet>
    </Panel>
  );
};
