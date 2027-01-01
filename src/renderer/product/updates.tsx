import React, { useCallback, useEffect, useRef, useState } from 'react';
import { LAST_CALL_SECONDS, type RunningWorkItem, type UpdateSnapshot } from '../../shared/types/updates';
import { Sheet } from '@boundaryapp/ui/sheet';
import { WorkingDot } from './chat/WorkingDot';
import { APP_NAME } from '../../shared/buildIdentity';
import { errorText } from '../../shared/utils/errorText';
import { Button } from '@boundaryapp/ui/button';
import { describeUpdate, remainingTasks, type UpdateActionId, type UpdateStage } from './updateModel';
import { cardOpenedStore, updatesStore, useCardOpened, useUpdates } from './updatesStore';

const UPDATED_CARD_MS = 10_000;

export { useUpdates } from './updatesStore';

export const UpdateTasks: React.FC<{ state: UpdateSnapshot }> = ({ state }) => (
  <ul className="wb-update-tasks">
    {state.waiting.map((item) => (
      <li key={item.id} className={item.finished ? 'is-finished' : ''}>
        {item.finished ? (
          <svg width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <path d="m1.5 5.5 2.5 2.5 4.5-6" />
          </svg>
        ) : (
          <WorkingDot label="Running" />
        )}
        <span>{item.title}</span>
      </li>
    ))}
  </ul>
);

function WorkIcon({ kind }: { kind: RunningWorkItem['kind'] }) {
  return (
    <span className="wb-update-work-icon">
      <svg
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {kind === 'chat' ? (
          <path d="M2.5 10.5v-7A1.5 1.5 0 0 1 4 2h6a1.5 1.5 0 0 1 1.5 1.5v4A1.5 1.5 0 0 1 10 9H6l-3.5 2.5z" />
        ) : kind === 'task' ? (
          <path d="M3 2.5v7M7 2.5v4M11 2.5v9" />
        ) : kind === 'call' ? (
          <path d="M2 7V6a5 5 0 0 1 10 0v1M2 7h2v4H3a1 1 0 0 1-1-1zM12 7h-2v4h1a1 1 0 0 0 1-1z" />
        ) : (
          <path d="M9.5 10.5 13 7 9.5 3.5M4.5 3.5 1 7l3.5 3.5" />
        )}
      </svg>
    </span>
  );
}

/** Electron's "Error invoking remote method …" prefix comes off; the handler's message stays. */
function failureText(what: string, error: unknown): string {
  const raw = errorText(error, '');
  const detail = raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').trim();
  return detail ? `Couldn’t ${what}. ${detail}` : `Couldn’t ${what}.`;
}

/** Runs a bridge call and hands its failure, as a line for people, to `onError`. */
function attempt(call: Promise<unknown> | undefined, what: string, onError: (message: string) => void): void {
  void call?.catch((error: unknown) => onError(failureText(what, error)));
}

const ignore = (): void => undefined;

/** **Restart to update**: restarts at once unless work is running, then asks in a sheet. */
export function useRestartToInstall(onError: (message: string) => void = ignore): {
  restart: () => void;
  sheet: React.ReactNode;
} {
  const [running, setRunning] = useState<RunningWorkItem[] | null>(null);
  const api = window.electronAPI?.updates;

  const restart = useCallback(() => {
    attempt(
      api?.restart({ force: false }).then((result) => {
        if (result.status === 'work-running') setRunning(result.items);
      }),
      'restart',
      onError
    );
  }, [api, onError]);

  const sheet = running ? (
    <Sheet
      open
      onClose={() => setRunning(null)}
      titleId="wb-update-restart-title"
      kicker="Restart to update"
      title="Some work is still running"
      actions={
        <>
          <Button variant="secondary" block type="button" onClick={() => setRunning(null)}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            block
            type="button"
            onClick={() => {
              setRunning(null);
              attempt(api?.restart({ force: true }), 'restart', onError);
            }}
          >
            Restart now
          </Button>
          <Button
            variant="primary"
            block
            type="button"
            onClick={() => {
              attempt(api?.restartWhenFinished(running), 'set the restart', onError);
              setRunning(null);
            }}
          >
            Restart when finished
          </Button>
        </>
      }
    >
      <p className="wb-sheet-lede">
        Restarting stops it where it is. {APP_NAME} can wait and restart when it finishes.
      </p>
      <ul className="wb-update-work">
        {running.map((item) => (
          <li key={item.id}>
            <WorkIcon kind={item.kind} />
            <div>
              <b>{item.title}</b>
              <small>{item.detail}</small>
            </div>
            <WorkingDot label="Running" />
          </li>
        ))}
      </ul>
      <p className="wb-sheet-note">
        {APP_NAME} can’t see whether an automation is running. A restart stops any that are.
      </p>
    </Sheet>
  ) : null;

  return { restart, sheet };
}

/**
 * Runs an action from the update description against the bridge. **See what changed** belongs
 * to the card, which handles it before this. A call that fails hands its line to `onError`.
 */
export function runUpdateAction(
  id: UpdateActionId,
  restartToUpdate: () => void,
  onError: (message: string) => void
): void {
  const api = window.electronAPI?.updates;
  switch (id) {
    case 'move-to-applications':
      attempt(api?.moveToApplications(), `move ${APP_NAME} to Applications`, onError);
      return;
    case 'restart-now':
      attempt(api?.restart({ force: true }), 'restart', onError);
      return;
    case 'cancel-waiting':
      attempt(api?.cancelWaiting(), 'cancel the restart', onError);
      return;
    case 'restart-to-update':
      restartToUpdate();
      return;
    case 'download':
      attempt(api?.download(), 'start the download', onError);
      return;
    case 'skip':
      attempt(api?.skipVersion(), 'skip this version', onError);
      return;
    case 'check':
      attempt(api?.check(), 'check for updates', onError);
      return;
    case 'see-what-changed':
      return;
  }
}

type RailStage = 'available' | 'failed' | 'downloading' | 'ready' | 'waiting';

function railStage(stage: UpdateStage): RailStage {
  switch (stage) {
    case 'last-call':
    case 'waiting':
      return 'waiting';
    case 'ready':
    case 'downloading':
    case 'failed':
      return stage;
    case 'blocked-folder':
    case 'needs-key':
    case 'key-rejected':
    case 'no-feed':
    case 'updated':
    case 'available':
    case 'check-failed':
    case 'current':
      return 'available';
  }
}

const DownloadGlyph = () => (
  <svg width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 2.5v7.5M4.8 6.8 8 10l3.2-3.2M3 13.2h10" />
  </svg>
);

const RING = 75.4;

/** Sits above Settings while an update is in play, and opens the card. */
export const UpdateRailButton: React.FC<{ className?: string }> = ({ className = '' }) => {
  const state = useUpdates();
  const cardOpened = useCardOpened();
  if (!state) return null;
  const description = describeUpdate(state);
  const stage = railStage(description.stage);
  const remaining = remainingTasks(state);
  const done = state.restartIn === null
    ? 1 - remaining / Math.max(1, state.waiting.length)
    : 1 - state.restartIn / LAST_CALL_SECONDS;
  // The rail's waiting label is shorter than the card's title, which counts the tasks.
  const label =
    stage === 'waiting'
      ? state.restartIn === null
        ? 'Restarting when work finishes'
        : 'Restarting soon'
      : description.title;
  const isOpen = cardOpened || state.showCard || state.showUpdated;
  const measured = state.downloadPercent !== null && state.downloadPercent < 100;
  return (
    <button
      type="button"
      data-update-button
      title={label}
      aria-label={label}
      aria-expanded={isOpen}
      onClick={() => {
        // Closing what opened by itself counts as closing it, so it doesn't reopen.
        const api = window.electronAPI?.updates;
        cardOpenedStore.set(!isOpen);
        if (state.showUpdated) void api?.closeUpdated();
        else if (state.showCard) void api?.closeCard();
      }}
      className={`wb-icon-btn wb-update-btn is-${stage} ${className}`}
    >
      {stage === 'ready' ? (
        <svg width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M13.2 8A5.2 5.2 0 1 1 11.6 4.3" />
          <path d="M13.2 2.4v3h-3" />
        </svg>
      ) : stage === 'waiting' ? (
        <>
          <svg className="wb-update-ring" viewBox="0 0 26 26" aria-hidden="true">
            <circle cx="13" cy="13" r="12" />
            <circle className="is-arc" cx="13" cy="13" r="12" strokeDasharray={RING} strokeDashoffset={RING * done} />
          </svg>
          <span className="wb-update-count">{state.restartIn ?? remaining}</span>
        </>
      ) : (
        <>
          {stage === 'downloading' ? (
            measured ? (
              <svg className="wb-update-ring" viewBox="0 0 26 26" aria-hidden="true">
                <circle cx="13" cy="13" r="12" />
                <circle
                  className="is-arc"
                  cx="13"
                  cy="13"
                  r="12"
                  strokeDasharray={RING}
                  strokeDashoffset={RING * (1 - (state.downloadPercent ?? 0) / 100)}
                />
              </svg>
            ) : (
              <svg className="wb-update-ring is-sweeping" viewBox="0 0 26 26" aria-hidden="true">
                <circle cx="13" cy="13" r="12" />
                <circle className="is-arc" cx="13" cy="13" r="12" strokeDasharray="20 56" />
              </svg>
            )
          ) : null}
          <DownloadGlyph />
        </>
      )}
    </button>
  );
};

/** Fills with the download, and loops when the total is unknown or Squirrel has the zip. */
function DownloadBar({ percent }: { percent: number | null }) {
  if (percent === null || percent === 100) {
    return (
      <div className="wb-update-bar" aria-hidden="true">
        <i />
      </div>
    );
  }
  return (
    <div
      className="wb-update-bar"
      role="progressbar"
      aria-label="Update download"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <i className="is-fill" style={{ width: `${percent}%` }} />
    </div>
  );
}

function Lines({ lines }: { lines: string[] }) {
  if (lines.length === 0) return null;
  return (
    <ul className="wb-update-lines">
      {lines.slice(0, 3).map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

/** How the card closes itself at each stage; a restart in progress can't be put away. */
const CARD_DISMISS: Partial<Record<UpdateStage, { label: string; link: boolean }>> = {
  updated: { label: 'Close', link: true },
  ready: { label: 'Later', link: false },
  downloading: { label: 'Hide', link: true },
  failed: { label: 'Later', link: false },
  available: { label: 'Later', link: false },
};

/** The update card beside the rail button (ADR 0037). It never takes focus. */
export const UpdateCard: React.FC<{ onOpenUpdates: () => void }> = ({ onOpenUpdates }) => {
  const state = useUpdates();
  const cardOpened = useCardOpened();
  const [error, setError] = useState<string | null>(null);
  const { restart, sheet } = useRestartToInstall(setError);
  const api = window.electronAPI?.updates;
  const ref = useRef<HTMLElement>(null);

  const updated = state?.showUpdated ? state.updated : null;
  const lastCall = state?.restartIn != null;
  const open = Boolean(state) && (lastCall || Boolean(updated) || cardOpened || Boolean(state?.showCard));

  const collapse = useCallback(() => {
    cardOpenedStore.set(false);
    const current = updatesStore.get();
    if (current?.showUpdated) void api?.closeUpdated();
    else if (current?.showCard) void api?.closeCard();
  }, [api]);

  useEffect(() => api?.onRestartRequested(restart), [api, restart]);

  useEffect(() => {
    if (!updated) return;
    const timer = setTimeout(collapse, UPDATED_CARD_MS);
    return () => clearTimeout(timer);
  }, [updated, collapse]);

  // A click anywhere else is Later. The rail button stays, so nothing is lost.
  useEffect(() => {
    if (!open || lastCall) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element;
      if (ref.current?.contains(target) || target.closest?.('[data-update-button]')) return;
      collapse();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, lastCall, collapse]);

  if (!state || !api) return null;

  const description = describeUpdate(state, { confirmUpdated: true });
  const { stage } = description;
  const dismiss = CARD_DISMISS[stage];
  const skip = description.actions.find((action) => action.id === 'skip');
  const run = (id: UpdateActionId) => {
    setError(null);
    if (id === 'see-what-changed') {
      collapse();
      onOpenUpdates();
    } else {
      runUpdateAction(id, restart, setError);
    }
  };

  const body = (
    <>
      {stage === 'downloading' || stage === 'available' ? (
        <div className="wb-update-card-head">
          <h3>{description.title}</h3>
          {/* The card is a live region, so the changing number stays out of it. */}
          {description.detail ? (
            <span
              className="wb-update-size"
              aria-hidden={stage === 'downloading' ? state.downloadPercent !== null : undefined}
            >
              {description.detail}
            </span>
          ) : null}
        </div>
      ) : (
        <h3>{description.title}</h3>
      )}
      {stage === 'waiting' ? (
        <UpdateTasks state={state} />
      ) : stage === 'updated' || stage === 'available' ? (
        <Lines lines={description.lines} />
      ) : (
        <p>{description.body}</p>
      )}
      {description.note ? <p>{description.note}</p> : null}
      {error ? (
        <p className="wb-update-error" role="alert">
          {error}
        </p>
      ) : null}
      {state.restartIn !== null && stage === 'last-call' ? (
        <div className="wb-update-bar" aria-hidden="true">
          <i className="is-drain" style={{ width: `${(state.restartIn / LAST_CALL_SECONDS) * 100}%` }} />
        </div>
      ) : null}
      {stage === 'downloading' ? <DownloadBar percent={state.downloadPercent} /> : null}
      {description.actions.length > 0 || dismiss ? (
        <div className="wb-update-actions">
          {description.actions
            .filter((action) => action.id !== 'skip')
            .map((action) => (
              <Button
                key={action.id}
                variant={action.primary ? 'primary' : 'secondary'}
                block
                type="button"
                disabled={action.disabled}
                onClick={() => run(action.id)}
              >
                {action.label}
              </Button>
            ))}
          {dismiss ? (
            dismiss.link ? (
              <button type="button" className="wb-update-link" onClick={collapse}>
                {dismiss.label}
              </button>
            ) : (
              <Button variant="secondary" block type="button" onClick={collapse}>
                {dismiss.label}
              </Button>
            )
          ) : null}
          {skip ? (
            <button type="button" className="wb-update-link" onClick={() => run('skip')}>
              {skip.label}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );

  return (
    <>
      {open && (state.version || updated) ? (
        <section
          ref={ref}
          className="wb-update-card"
          role="status"
          aria-label={`${APP_NAME} update`}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !lastCall) collapse();
          }}
        >
          {body}
        </section>
      ) : null}
      {sheet}
    </>
  );
};
