import React, { useEffect, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Callout } from '../../components/ui/alert';
import { Pill } from '../../components/ui/badge';
import { RestartChoices, RunningNotice, useAssistantRestart, useRunningWork } from '../assistantRestart';
import { usePendingChanges } from './useTwenty';

/**
 * The changes that wait for an assistant restart, with the restart. A restart stops agent work
 * that runs, so while some does the bar offers to wait for it.
 */
export const PendingRestartBar: React.FC = () => {
  const changes = usePendingChanges();
  const waiting = changes.length > 0;
  const work = useRunningWork(waiting);
  const [later, setLater] = useState(false);
  const assistant = useAssistantRestart({ waiting });
  const { restart, restarting, error } = assistant;

  // A new or changed list is news again, so the folded note opens back up.
  const key = changes.join('\n');
  useEffect(() => setLater(false), [key]);

  if (!waiting) return null;
  const busy = work.length > 0;

  if (later && !restarting) {
    return (
      <div role="status" className="flex flex-col gap-1.5 text-xs text-fg-muted">
        <div className="flex flex-wrap items-center gap-3">
          <span>
            {changes.length === 1 ? '1 change waits' : `${changes.length} changes wait`} for an assistant restart.
          </span>
          <Button type="button" size="sm" variant="secondary" onClick={restart}>
            Restart assistant
          </Button>
        </div>
        {busy ? <RunningNotice work={work} /> : null}
        {error ? <Callout variant="destructive">{error}</Callout> : null}
      </div>
    );
  }

  return (
    <section
      role="status"
      className="flex flex-wrap items-start gap-3 rounded-lg border border-brand/40 bg-brand-dim p-4"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <h2 className="font-medium text-fg">
          {changes.length === 1
            ? 'Restart the assistant to finish this change'
            : `Restart the assistant to finish these ${changes.length} changes`}
        </h2>
        <ul className="list-disc pl-4 text-xs text-fg-muted">
          {changes.map((change) => (
            <li key={change}>{change}</li>
          ))}
        </ul>
        {busy && !restarting ? <RunningNotice work={work} /> : null}
        {error ? <Callout variant="destructive">{error}</Callout> : null}
      </div>
      {restarting ? (
        <div className="flex flex-wrap gap-2">
          <Pill variant="brand" dot>
            Restarting…
          </Pill>
        </div>
      ) : (
        <RestartChoices restart={assistant} busy={busy} size="sm" onLater={() => setLater(true)} />
      )}
    </section>
  );
};
