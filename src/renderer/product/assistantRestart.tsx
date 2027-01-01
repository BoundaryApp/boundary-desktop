import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@boundaryapp/ui/button';
import type { RunningWorkItem } from '../../shared/types/updates';
import { errorText } from '../../shared/utils/errorText';
import type { IpcResult } from '../../shared/ipc/result';

// Restarting the assistant: the running agent work a restart would stop, waiting for it to end,
// and the restart itself with its choices. Settings › Assistant, the pending-changes bar, the
// store's restart bar, an install's restart step and the Stack location switch use it.

/** How often "Restart when the task finishes" asks whether agent work still runs. */
const WORK_POLL_MS = 5000;

/** Agent work that a restart would stop, read when `active` turns true. */
export function useRunningWork(active: boolean): RunningWorkItem[] {
  const [items, setItems] = useState<RunningWorkItem[]>([]);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    window.electronAPI.addons
      .runningWork()
      .then((next) => {
        if (alive) setItems(next);
      })
      .catch((): void => undefined);
    return () => {
      alive = false;
    };
  }, [active]);
  return items;
}

/** "Restart when the task finishes": while `queued` and `waiting`, asks until no work runs, then calls `fire` once. */
export function useRestartWhenIdle(queued: boolean, waiting: boolean, fire: () => void): void {
  const latest = useRef(fire);
  latest.current = fire;
  useEffect(() => {
    if (!queued || !waiting) return;
    let fired = false;
    const timer = setInterval(() => {
      void window.electronAPI.addons
        .runningWork()
        .then((work) => {
          if (fired || work.length) return;
          fired = true;
          clearInterval(timer);
          latest.current();
        })
        .catch((): void => undefined);
    }, WORK_POLL_MS);
    return () => clearInterval(timer);
  }, [queued, waiting]);
}

const KIND_NOUN: Record<RunningWorkItem['kind'], string> = {
  coding: 'coding task',
  task: 'task',
  chat: 'chat',
  call: 'call',
};

/** What a restart would stop, in the mock's words. */
export const RunningNotice: React.FC<{ work: RunningWorkItem[] }> = ({ work }) => {
  if (work.length === 1) {
    const item = work[0]!;
    return (
      <p className="text-xs text-fg-muted">
        {`A ${KIND_NOUN[item.kind]} is running in `}
        <b>{item.title}</b>
        {'. Restarting now stops it; it can be resumed afterwards.'}
      </p>
    );
  }
  return (
    <p className="text-xs text-fg-muted">
      {`${work.length} things are running: `}
      <b>{work.map((w) => w.title).join(', ')}</b>
      {'. Restarting now stops them; they can be resumed afterwards.'}
    </p>
  );
};

interface AssistantRestartOptions {
  /**
   * A restart is on offer (pending changes, or the confirm step). A queued restart fires only
   * while this holds, and is dropped once it stops holding.
   */
  waiting: boolean;
  /** Called as a restart starts, whether from a click or a queue that fired. */
  onStart?: () => void;
  /** Called when the restart succeeded. */
  onRestarted?: () => void;
  /**
   * What restarts. Defaults to `addons.applyPending`; an install's restart step passes
   * `addons.restart(id)`.
   */
  action?: () => Promise<IpcResult>;
}

export interface AssistantRestart {
  /** Restarts now (`action`, by default `addons.applyPending`). */
  restart: () => void;
  /** Restarts once no agent work runs. */
  queue: () => void;
  queued: boolean;
  restarting: boolean;
  /** Why the last restart failed. */
  error: string | null;
  clearError: () => void;
}

export const RESTART_FAILED = 'The assistant didn’t restart.';

/**
 * The assistant restart that Settings › Assistant, the pending-changes bar, the store's restart
 * bar and an install's restart step offer: restart now, or queue it until running agent work
 * finishes.
 */
export function useAssistantRestart({
  waiting,
  onStart,
  onRestarted,
  action,
}: AssistantRestartOptions): AssistantRestart {
  const [queued, setQueued] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const callbacks = useRef({ onStart, onRestarted, action });
  callbacks.current = { onStart, onRestarted, action };

  // A queue is for what was waiting when it was made. Once that is gone, the next offer asks again.
  useEffect(() => {
    if (!waiting) setQueued(false);
  }, [waiting]);

  const restart = useCallback((): void => {
    setQueued(false);
    setRestarting(true);
    setError(null);
    callbacks.current.onStart?.();
    const run = callbacks.current.action ?? (() => window.electronAPI.addons.applyPending());
    void run()
      .then((result) => {
        if (result.success) callbacks.current.onRestarted?.();
        else setError(result.error ?? RESTART_FAILED);
      })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setRestarting(false));
  }, []);
  useRestartWhenIdle(queued, waiting, restart);

  const queue = useCallback(() => setQueued(true), []);
  const clearError = useCallback(() => setError(null), []);
  return { restart, queue, queued, restarting, error, clearError };
}

/**
 * The restart buttons. While agent work runs (`busy`): "Restart when the task finishes", which
 * queues it, and "Restart now". Otherwise one "Restart assistant", with "Later" when `onLater` is
 * given. `onCancel` adds "Cancel" in both. `queuedNote` shows under the buttons while queued.
 */
export const RestartChoices: React.FC<{
  restart: Pick<AssistantRestart, 'restart' | 'queue' | 'queued' | 'restarting'>;
  busy: boolean;
  size?: 'sm';
  /** Every button secondary, for a Settings row. */
  quiet?: boolean;
  onLater?: () => void;
  onCancel?: () => void;
  queuedNote?: string;
  /** The buttons' row; `contents` puts them in the parent's flex row. */
  className?: string;
}> = ({ restart: { restart, queue, queued, restarting }, busy, size, quiet, onLater, onCancel, queuedNote, className }) => {
  const main = quiet ? 'secondary' : undefined;
  return (
    <>
      <div className={className ?? 'flex flex-wrap gap-2'}>
        {busy ? (
          <>
            <Button type="button" size={size} variant={main} disabled={queued || restarting} onClick={queue}>
              {queued ? 'Restarts when the task finishes' : 'Restart when the task finishes'}
            </Button>
            <Button type="button" size={size} variant="secondary" disabled={restarting} onClick={restart}>
              Restart now
            </Button>
          </>
        ) : (
          <>
            <Button type="button" size={size} variant={main} disabled={restarting} onClick={restart}>
              Restart assistant
            </Button>
            {onLater ? (
              <Button type="button" size={size} variant="secondary" onClick={onLater}>
                Later
              </Button>
            ) : null}
          </>
        )}
        {onCancel ? (
          <Button type="button" size={size} variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
      {queued && queuedNote ? <p className="text-xs text-fg-faint">{queuedNote}</p> : null}
    </>
  );
};
