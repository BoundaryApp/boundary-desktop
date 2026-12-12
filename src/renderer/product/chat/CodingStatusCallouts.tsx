import React, { useState } from 'react';
import type { HermesProjectRecord, HermesProjectSourcesInspect } from '../../../shared/types/hermesProjectTypes';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Callout } from '../../components/ui/alert';
import { Button } from '../../components/ui/button';
import {
  dismissCodingError,
  forceQueuedCodingChanges,
  runCodingChange,
  useCodingFolders,
} from './codingFoldersStore';
import type { FolderRowItem } from './FolderRows';
import { useProjectSourceWarnings } from './projectSourceWarnings';

const CHECKLIST = ['Saved', 'Restarting the coding agent', 'Checking it can open the folder'];

export interface CodingStatusCalloutsProps {
  project: HermesProjectRecord;
  inspect: HermesProjectSourcesInspect | null;
  rows: FolderRowItem[];
  connecting: boolean;
  onAddFolder: () => void;
  onRefreshIndex: () => void;
  onRemoveSource: (sourceId: string) => void;
}

/**
 * The callouts above the rail's sections: the coding agent connecting, waiting, failing or
 * unable to open a folder, Hermes waiting for a restart, and the project's folder warnings.
 */
export function CodingStatusCallouts({
  project,
  inspect,
  rows,
  connecting,
  onAddFolder,
  onRefreshIndex,
  onRemoveSource,
}: CodingStatusCalloutsProps) {
  const coding = useCodingFolders();
  const warnings = useProjectSourceWarnings(project, inspect);
  const [restartingHermes, setRestartingHermes] = useState(false);
  const { unmounted, showWritable, showStale } = warnings;
  const connectingNow = Object.values(coding.pending).includes('connecting');
  const queuedNow = Object.values(coding.pending).includes('queued');
  const notVisibleRows = rows.filter((item) => item.view.notVisible);
  const hermesPendingRows = rows.filter((item) => item.view.hermesPending);

  const retryCoding = (hostPath: string | null) => {
    void runCodingChange(hostPath ? [hostPath] : [], () => window.electronAPI.codingFolders.retry());
  };

  const restartHermes = async () => {
    setRestartingHermes(true);
    try {
      // Applies the new grants, or shows main's failure in the error callout.
      await runCodingChange([], () => window.electronAPI.codingFolders.restartHermes());
    } finally {
      setRestartingHermes(false);
    }
  };

  return (
    <>
      {connectingNow ? (
        <Callout variant="code" layout="stacked" size="sm" className="wb-insp-callout" role="status">
          <b>Connecting the coding agent</b>
          <ul className="wb-checklist">
            {CHECKLIST.map((label, index) => {
              const step = coding.step ?? 0;
              const tone = index < step ? 'is-done' : index === step ? 'is-now' : '';
              return (
                <li key={label} className={tone}>
                  <span className="tick" aria-hidden="true">
                    {index < step ? '✓' : index === step ? '•' : '·'}
                  </span>
                  {index === 0 ? `Saved to ${project.name}` : label}
                </li>
              );
            })}
          </ul>
          <p>Chats keep working. New coding tasks wait until this finishes.</p>
        </Callout>
      ) : null}
      {queuedNow ? (
        <Callout variant="warn" layout="row" size="sm" className="wb-insp-callout" role={undefined}>
          <p>
            Waiting for {coding.waitingFor.length ? `“${coding.waitingFor.join('”, “')}”` : 'a coding task'}{' '}
            to finish before restarting the coding agent.
          </p>
          <Button variant="secondary" size="sm" type="button" onClick={forceQueuedCodingChanges}>
            Stop task and add now
          </Button>
        </Callout>
      ) : null}
      {coding.error ? (
        <Callout variant="destructive" layout="stacked" size="sm" className="wb-insp-callout" role="alert">
          <p>{coding.error.message}</p>
          <div className="wb-callout-actions">
            <Button
              variant="secondary"
              size="sm"
              type="button"
              disabled={connectingNow}
              onClick={() => retryCoding(coding.error?.hostPath ?? null)}
            >
              Retry
            </Button>
            <Button variant="secondary" size="sm" type="button" onClick={dismissCodingError}>
              Dismiss
            </Button>
          </div>
        </Callout>
      ) : notVisibleRows.length > 0 && !connectingNow ? (
        <Callout variant="destructive" layout="stacked" size="sm" className="wb-insp-callout" role={undefined}>
          <p>
            The coding agent can’t open {notVisibleRows.map((item) => item.row.id).join(', ')}.
            {APP_NAME}’s container engine only shares your home folder.
          </p>
          <div className="wb-callout-actions">
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => retryCoding(notVisibleRows[0]?.row.hostPath ?? null)}
            >
              Retry
            </Button>
            {notVisibleRows[0] && !notVisibleRows[0].row.isHub ? (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => onRemoveSource(notVisibleRows[0].row.id)}
              >
                Remove
              </Button>
            ) : null}
          </div>
        </Callout>
      ) : null}
      {hermesPendingRows.length > 0 && !connectingNow ? (
        <Callout layout="row" size="sm" className="wb-insp-callout" role={undefined}>
          <p>
            The coding agent can work in {hermesPendingRows.map((item) => item.row.id).join(', ')}{' '}
            now. Hermes’s own edits there start after it restarts.
          </p>
          <Button
            variant="secondary"
            size="sm"
            type="button"
            disabled={restartingHermes}
            onClick={() => void restartHermes()}
          >
            {restartingHermes ? 'Restarting…' : 'Restart Hermes now'}
          </Button>
        </Callout>
      ) : null}
      {unmounted ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-insp-callout" role={undefined}>
          <p>{inspect?.nextStep?.title ?? `${unmounted.id} isn’t visible yet.`}</p>
          <Button variant="secondary" size="sm" type="button" disabled={connecting} onClick={onAddFolder}>
            Remount
          </Button>
        </Callout>
      ) : null}
      {showWritable ? (
        <Callout variant="warn" layout="row" size="sm" className="wb-insp-callout" role={undefined}>
          <p>{inspect?.nextStep?.title ?? 'This extra folder is writable.'}</p>
          <Button variant="secondary" size="sm" type="button" onClick={warnings.keepWritable}>
            Keep
          </Button>
        </Callout>
      ) : null}
      {showStale ? (
        <Callout variant="warn" layout="row" size="sm" className="wb-insp-callout" role={undefined}>
          <p>{inspect?.nextStep?.title ?? 'Index is behind the files.'}</p>
          <Button
            variant="secondary"
            size="sm"
            type="button"
            disabled={connecting}
            onClick={onRefreshIndex}
          >
            Refresh
          </Button>
        </Callout>
      ) : null}
    </>
  );
}
