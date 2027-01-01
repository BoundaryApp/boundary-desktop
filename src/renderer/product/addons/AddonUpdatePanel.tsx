import React, { useState } from 'react';
import { Button } from '@boundaryapp/ui/button';
import { Callout } from '@boundaryapp/ui/alert';
import type { AddonInstallSnapshot, AddonListing } from '../../../shared/types/addons';
import { APP_NAME } from '../../../shared/buildIdentity';
import { ADDON_FACTS, canRetryUpdate, inProgress, isRunning, pauseText, stuckText, undoneText, updateFailure } from './addonCopy';
import { LogTail, Panel } from './AddonPanel';
import { startAddonUpdate, useAnyAddonInstall } from './useAddons';

type RunError = NonNullable<AddonInstallSnapshot['error']>;

/** An update that didn't work: `text`, the run's own lines behind Show details, and any buttons. */
const FailedUpdate: React.FC<{
  variant: 'warn' | 'destructive';
  text: string;
  error?: RunError;
  children?: React.ReactNode;
}> = ({ variant, text, error, children }) => {
  const [open, setOpen] = useState(false);
  return (
    <Callout variant={variant} layout="stacked">
      <p>{text}</p>
      {open && error ? <LogTail lines={[error.message, ...error.logTail]} /> : null}
      {error || children ? (
        <div className="wb-callout-actions">
          {children}
          {error ? (
            <Button type="button" size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? 'Hide details' : 'Show details'}
            </Button>
          ) : null}
        </div>
      ) : null}
    </Callout>
  );
};

/** The version on offer: what it changes, what the update stops, and Update. */
const Offer: React.FC<{ listing: AddonListing; offer: NonNullable<AddonListing['offer']>; locked: boolean }> = ({
  listing,
  offer,
  locked,
}) => (
  <>
    <p className="text-xs text-fg">
      {`Version ${offer.version} is available.${listing.version ? ` You have ${listing.version}.` : ''}`}
    </p>
    {offer.summary.length ? (
      <ul className="flex list-disc flex-col gap-1 pl-4 text-xs leading-relaxed text-fg-muted">
        {offer.summary.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    ) : null}
    {offer.notes ? (
      <a href={offer.notes} target="_blank" rel="noreferrer" className="self-start text-xs text-brand hover:underline">
        What changed
      </a>
    ) : null}
    <p className="text-xs leading-relaxed text-fg-muted">{pauseText(listing.entry.id)}</p>
    <div>
      <Button type="button" size="sm" disabled={locked} onClick={() => startAddonUpdate(listing, offer.version)}>
        Update
      </Button>
    </div>
  </>
);

/**
 * An add-on page's Updates panel: the version on offer, a running update, or what became of the
 * last one. The run that has just ended comes first; after a relaunch, what main recorded.
 */
export const AddonUpdatePanel: React.FC<{ listing: AddonListing; onShowProgress(): void }> = ({
  listing,
  onShowProgress,
}) => {
  const { entry, installed, stopped, updatable } = listing;
  const { id } = entry;
  const short = ADDON_FACTS[id].shortName;
  const current = useAnyAddonInstall();
  const run = current?.id === id && current.kind === 'update' ? current : null;
  const update = run?.update;
  // The listing still names the old version until it's read again.
  const landed = run?.done && !run.cancelled && update ? update.version : null;
  const version = landed ?? listing.version;
  const offer = listing.offer?.version === landed ? null : listing.offer;

  if (run && update && inProgress(run)) {
    return (
      <Panel title="Updates" lead={`Updating to ${update.version}…`}>
        <div>
          <Button type="button" size="sm" variant="secondary" onClick={onShowProgress}>
            Show progress
          </Button>
        </div>
      </Panel>
    );
  }
  const failure = updateFailure(run);
  if (run?.error && update && failure === 'stuck') {
    return (
      <Panel title="Updates">
        <FailedUpdate variant="destructive" text={stuckText(id, update.version, update.from)} error={run.error} />
      </Panel>
    );
  }
  if (!updatable) return <Panel title="Updates" lead={`${entry.name} updates when ${APP_NAME} updates its stack.`} />;

  const recorded = listing.updateUndone?.version ?? null;
  // Main drops its record once a newer version is offered, and a run that left none gives way too.
  const live =
    failure === 'undone' && update && (!offer || offer.version === update.version || recorded === update.version) ? update : null;
  const undone = live?.version ?? recorded;
  const shownOffer = offer && offer.version !== undone ? offer : null;
  const otherRun = isRunning(current);
  const locked = otherRun || stopped;

  return (
    <Panel title="Updates">
      {failure === 'unfinished' && run?.error && update ? (
        <Callout variant="destructive" layout="stacked">
          <p>{`The update to ${update.version} didn’t finish.`}</p>
          <p>{run.error.message}</p>
        </Callout>
      ) : null}
      {undone ? (
        <FailedUpdate
          variant="warn"
          text={undoneText(id, undone, live ? (live.from ?? version) : version, !stopped)}
          error={live ? run?.error : undefined}
        >
          {canRetryUpdate(listing, undone) ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={locked}
              onClick={() => startAddonUpdate(listing, undone, true)}
            >
              Try again
            </Button>
          ) : null}
        </FailedUpdate>
      ) : null}
      {shownOffer ? <Offer listing={listing} offer={shownOffer} locked={locked} /> : null}
      {undone || shownOffer ? (
        otherRun ? (
          <p className="text-xs text-fg-faint">{`Another add-on is being changed. Update ${short} when that finishes.`}</p>
        ) : stopped ? (
          <p className="text-xs text-fg-faint">{`Start ${short}, then update it.`}</p>
        ) : null
      ) : (
        <p className="text-xs leading-relaxed text-fg-muted">
          {`${installed && version ? `You have ${short} ${version}. ` : ''}New versions appear here once they’re tested with your agent stack.`}
        </p>
      )}
    </Panel>
  );
};
