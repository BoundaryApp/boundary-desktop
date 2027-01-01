import React, { useState } from 'react';
import { Button } from '@boundaryapp/ui/button';
import { useSheetAction } from '@boundaryapp/ui/use-sheet-action';
import { wholeGB, type GiveBackView } from '../../../shared/engineGiveBack';
import type { RunningWorkItem } from '../../../shared/types/updates';
import { createIpcStore, followMain, useIpcStore } from '../../lib/ipcStore';
import { RunningNotice, useRestartWhenIdle } from '../assistantRestart';
import { lineFromIpc } from './addonPageActions';

const giveBack = createIpcStore<GiveBackView>({
  initial: null,
  start: (store) =>
    followMain(store, {
      read: () => window.electronAPI.engine.giveBackView(),
      onChange: (apply) => window.electronAPI.engine.onGiveBackChanged(apply),
    }),
});

const later = (): void => void window.electronAPI.engine.giveBackLater();

const Card: React.FC<{ title: string; dismiss: string; children: React.ReactNode }> = ({ title, dismiss, children }) => (
  <section className="wb-addon-alert" role="alert" aria-labelledby="engine-give-back">
    <div className="wb-addon-alert-head">
      <h3 id="engine-give-back">{title}</h3>
      <button type="button" className="wb-addon-alert-later" onClick={later}>
        {dismiss}
      </button>
    </div>
    {children}
  </section>
);

const Offer: React.FC<{ mib: number }> = ({ mib }) => {
  /** Agent work the restart would stop, once a click found some. */
  const [work, setWork] = useState<RunningWorkItem[]>([]);
  const [queued, setQueued] = useState(false);
  const { busy, error, setError, run } = useSheetAction();
  const size = wholeGB(mib);

  const start = async (stopWork: boolean): Promise<void> => {
    setQueued(false);
    // The start-up screen replaces this card once main begins, so only a refusal gets back here.
    const refusal = await run(() => lineFromIpc(() => window.electronAPI.engine.giveBack({ stopWork }), 'The memory wasn’t given back.'));
    if (refusal) setError(refusal);
  };
  const askFirst = async (): Promise<void> => {
    const running = await window.electronAPI.addons.runningWork().catch((): RunningWorkItem[] => []);
    setWork(running);
    if (running.length === 0) await start(false);
  };
  useRestartWhenIdle(queued, true, () => {
    setWork([]);
    void start(false);
  });

  return (
    <Card title="Give memory back" dismiss="Later">
      <p>
        {`The container engine is ${size} larger than it needs to be. Giving it back restarts the assistant, which takes about two minutes. Later leaves it to the next launch.`}
      </p>
      {work.length ? <RunningNotice work={work} /> : null}
      {error ? <p className="wb-addon-alert-error">{error}</p> : null}
      <div className="wb-callout-actions">
        {work.length ? (
          <>
            <Button type="button" size="sm" disabled={queued || busy} onClick={() => setQueued(true)}>
              {queued ? 'Gives back when the task finishes' : 'Give back when the task finishes'}
            </Button>
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void start(true)}>
              {`Give back ${size} now`}
            </Button>
          </>
        ) : (
          <Button type="button" size="sm" disabled={busy} onClick={() => void askFirst()}>
            {`Give back ${size} now`}
          </Button>
        )}
      </div>
    </Card>
  );
};

/**
 * On every screen, the offer to restart the container engine at a smaller size after something was
 * turned off (ADR 0055 §4), or why that didn't work. Main decides when there is one.
 */
export const GiveBackCard: React.FC = () => {
  const view = useIpcStore(giveBack);
  if (!view) return null;
  if (view.kind === 'offer') return <Offer mib={view.mib} />;
  return (
    <Card title="Memory wasn’t given back" dismiss="Close">
      <p>{view.message}</p>
    </Card>
  );
};
