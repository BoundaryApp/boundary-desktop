import React, { useRef, useState } from 'react';
import type { SharedFolderOnMac } from '@boundary/circles/shared';
import { abbreviateHome } from '../../../shared/utils/format';
import type { HermesProjectRecord, HermesSourceRow } from '../../../shared/types/hermesProjectTypes';
import { Button } from '../../components/ui/button';
import { useDismiss } from '../../components/ui/use-dismiss';
import { useBuiltinAgentName } from '../useBuiltinAgentName';
import { folderKey, type FolderRowView } from './codingFolderView';
import { useCodingFolders, type CodingChangeMode } from './codingFoldersStore';
import { sharedRowView } from './sharedFolderProject';
import { useCodingGrant } from './useCodingGrant';
import { CodingBusyButtons, CodingBusyWarning } from './CodingBusyChoice';
import { CODING_COPY } from './codingCopy';

/** One of the project's folders with how the rail shows it. */
export interface FolderRowItem {
  row: HermesSourceRow;
  view: FolderRowView;
  shared: SharedFolderOnMac | null;
}

export interface FolderRowsProps {
  project: HermesProjectRecord;
  rows: FolderRowItem[];
  connecting: boolean;
  onAddFolder: () => void;
  onRevealSource: (sourceId: string) => void;
  onRemoveSource: (sourceId: string) => void;
  /** **Delete…** on a coding folder: the rail opens its sheet for this path. */
  onDeleteFolder: (hostPath: string) => void;
  /** A folder's name lists its files in the panel (ADR 0078 §4); absent leaves it plain text. */
  onBrowse?: (row: HermesSourceRow) => void;
}

function sourcePathLabel(row: HermesSourceRow): string {
  if (row.isHub) return 'This folder';
  return abbreviateHome(row.hostPath);
}

/** A folder row's name, path and who-can-use-it lines; a button that lists its files with `onBrowse`. */
function FolderMain({
  row,
  view,
  shared,
  agentName,
  onBrowse,
}: FolderRowItem & { agentName: string; onBrowse?: (row: HermesSourceRow) => void }) {
  const lines = (
    <>
      <span className="id" title={row.id}>
        {row.id}
      </span>
      <span className="path mono" title={sourcePathLabel(row)}>
        {sourcePathLabel(row)}
      </span>
      {view.who ? <span className="wb-src-who">{view.who}</span> : null}
      {shared ? (
        <span className="wb-src-shared">
          <span className={`wb-src-pill ${shared.ended === null ? 'shared' : 'ended'}`}>
            {sharedRowView(shared, view.coding, agentName).tag}
          </span>
          <span className="wb-src-who">{sharedRowView(shared, view.coding, agentName).line}</span>
        </span>
      ) : null}
    </>
  );
  return onBrowse ? (
    <button
      type="button"
      className="wb-src-main is-browse"
      title={`Show files in ${row.id}`}
      onClick={() => onBrowse(row)}
    >
      {lines}
    </button>
  ) : (
    <div className="wb-src-main">{lines}</div>
  );
}

/** The rail's Folders section: each folder's row and actions, and the allow-coding popover. */
export function FolderRows({
  project,
  rows,
  connecting,
  onAddFolder,
  onRevealSource,
  onRemoveSource,
  onDeleteFolder,
  onBrowse,
}: FolderRowsProps) {
  const coding = useCodingFolders();
  const agentName = useBuiltinAgentName();
  const [allowOpen, setAllowOpen] = useState(false);
  const allowGrant = useCodingGrant();
  const allowAgent = allowGrant.agent;
  const allowRef = useRef<HTMLDivElement | null>(null);
  const allowTriggerRef = useRef<HTMLButtonElement | null>(null);
  useDismiss(allowRef, allowOpen, () => setAllowOpen(false), { returnFocusTo: allowTriggerRef });
  const connectingNow = Object.values(coding.pending).includes('connecting');

  const openAllowCoding = () => {
    setAllowOpen(true);
    void allowGrant.check();
  };

  const allowCoding = (mode: CodingChangeMode) => {
    setAllowOpen(false);
    const projectId = project.id;
    void allowGrant
      .apply([folderKey(project.hostPath)], mode, (stopRunningTask) =>
        window.electronAPI.codingFolders.setProjectFolder({
          projectId,
          enabled: true,
          stopRunningTask,
        })
      )
      .then((result) => {
        // A task started after the check: offer the wait-or-stop choice again.
        if (result.busy?.busy) setAllowOpen(true);
      });
  };

  const allowPopover = allowOpen ? (
    <div
      ref={allowRef}
      className="wb-popover"
      role="dialog"
      aria-labelledby="wb-allow-coding-title"
    >
      <h4 id="wb-allow-coding-title">Let the coding agent work in {project.name}?</h4>
      <p>
        {agentName} can already edit this folder, and it asks before risky commands. The coding
        agent works without asking.
      </p>
      <ul>
        <li>
          {CODING_COPY.editsIn} <span className="mono">{abbreviateHome(project.hostPath)}</span>
        </li>
        <li>{CODING_COPY.commands}</li>
        <li>{CODING_COPY.envHidden}</li>
        <li>{CODING_COPY.everyProject}</li>
      </ul>
      {allowAgent?.busy ? (
        <CodingBusyWarning agent={allowAgent} verb="allow" look="popover" />
      ) : null}
      <div className="wb-popover-actions">
        <Button variant="secondary" block type="button" onClick={() => setAllowOpen(false)}>
          Not now
        </Button>
        {allowAgent?.busy ? (
          <CodingBusyButtons verb="allow" look="popover" onChoose={allowCoding} />
        ) : (
          <Button
            variant="primary"
            block
            type="button"
            disabled={!allowAgent}
            onClick={() => allowCoding('now')}
          >
            {allowAgent ? 'Allow coding' : 'Checking…'}
          </Button>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      <div className="wb-src-hed">
        <span>Folders</span>
        <button
          type="button"
          className="wb-src-hed-act"
          disabled={connecting}
          onClick={onAddFolder}
        >
          Add…
        </button>
      </div>
      {rows.map(({ row, view, shared }) => (
        <React.Fragment key={row.id}>
          <div className={`wb-src${view.pill.tone === 'busy' ? ' is-fresh' : ''}`}>
            <FolderMain row={row} view={view} shared={shared} agentName={agentName} onBrowse={onBrowse} />
            <span className="wb-src-meta">
              <span className={`wb-src-pill ${view.pill.tone}`}>
                {view.pill.tone === 'busy' ? <span className="wb-spin" aria-hidden="true" /> : null}
                {view.pill.label}
              </span>
              {view.canAllowCoding ? (
                <button
                  type="button"
                  className="wb-src-open"
                  disabled={connecting || connectingNow}
                  ref={allowTriggerRef}
                  onClick={openAllowCoding}
                >
                  Allow coding…
                </button>
              ) : null}
              <button
                type="button"
                className="wb-src-open"
                onClick={() => onRevealSource(row.id)}
              >
                Open
              </button>
              {!row.isHub ? (
                <button
                  type="button"
                  className="wb-src-remove"
                  disabled={connecting}
                  onClick={() => onRemoveSource(row.id)}
                >
                  Remove
                </button>
              ) : null}
              {!row.isHub && view.coding && view.pill.tone !== 'busy' ? (
                <button
                  type="button"
                  className="wb-src-remove"
                  disabled={connecting || connectingNow}
                  onClick={() => onDeleteFolder(row.hostPath)}
                >
                  Delete…
                </button>
              ) : null}
            </span>
          </div>
          {row.isHub ? allowPopover : null}
        </React.Fragment>
      ))}
      {coding.managed && rows.length > 0 ? (
        <div className="wb-src-legend">
          <span>
            <span className="wb-src-pill code">Coding</span> edit files and run commands
          </span>
          <span>
            <span className="wb-src-pill ok">Read-only</span> {agentName} reads, nothing writes
          </span>
        </div>
      ) : null}
    </>
  );
}
