import React, { useRef, useState } from 'react';
import type { SharedFolderOnMac } from '@boundary/circles/shared';
import { abbreviateHome } from '../../../shared/utils/format';
import type { HermesProjectRecord, HermesSourceRow } from '../../../shared/types/hermesProjectTypes';
import { Button } from '../../components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/ui/menu';
import { useDismiss } from '../../components/ui/use-dismiss';
import { useBuiltinAgentName } from '../useBuiltinAgentName';
import { folderAccess, folderKey, type FolderRowView } from './codingFolderView';
import { useCodingFolders, type CodingChangeMode } from './codingFoldersStore';
import { sharedRowView } from './sharedFolderProject';
import { useCodingGrant } from './useCodingGrant';
import { CodingBusyButtons, CodingBusyWarning } from './CodingBusyChoice';
import { CODING_COPY } from './codingCopy';
import { FolderIcon, MoreIcon, PlusIcon } from './panelIcons';
import { FILE_MANAGER } from '../thisHost';

/** One of the project's folders with how the panel shows it. */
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
  /** **Delete…** on a coding folder: the panel opens its sheet for this path. */
  onDeleteFolder: (hostPath: string) => void;
  /** The project's own actions, at the end of the section label. */
  projectMenu?: React.ReactNode;
}

function sourcePathLabel(row: HermesSourceRow): string {
  if (row.isHub) return 'This folder';
  return abbreviateHome(row.hostPath);
}

/** A menu that keeps its own open state. */
export function MenuButton({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      {children}
    </Menu>
  );
}

const TAG_TONE: Record<string, string> = {
  'Can edit': 'ok',
  'Read only': '',
  'Not visible': 'bad',
};

/**
 * The project panel's Folders section (quiet start decision 4): each folder with its access tag
 * (Can edit, Read only, Not visible) and coding state, a ⋯ menu for its actions, and **+** to
 * add one. The allow-coding popover opens under the main folder's row.
 */
export function FolderRows({
  project,
  rows,
  connecting,
  onAddFolder,
  onRevealSource,
  onRemoveSource,
  onDeleteFolder,
  projectMenu,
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
    <section className="wb-pp-sect" aria-label="Folders">
      <div className="wb-sect wb-pp-label">
        <span className="wb-pp-label-text">Folders</span>
        {projectMenu}
        <Button
          type="button"
          variant="quiet"
          size="icon-sm"
          className="wb-pp-add"
          title="Add a folder"
          aria-label="Add a folder"
          disabled={connecting}
          onClick={onAddFolder}
        >
          <PlusIcon />
        </Button>
      </div>
      {rows.length === 0 ? <p className="wb-rail-empty">No folders yet.</p> : null}
      {rows.map(({ row, view, shared }) => {
        const busy = view.pill.tone === 'busy' || view.pill.label === 'Queued';
        const access = folderAccess(row, view);
        const sharedView = shared ? sharedRowView(shared, view.coding, agentName) : null;
        const details = [sourcePathLabel(row), view.who].filter(Boolean).join(' · ');
        // The tag says what agents can do; the line under it only when something needs saying.
        const note = view.hermesPending || view.notVisible ? view.who : null;
        return (
          <React.Fragment key={row.id}>
            <div className="wb-pp-folder" data-testid={`folder-${row.id}`}>
              <FolderIcon />
              <span className="wb-pp-folder-name" title={details}>
                {row.id}
              </span>
              <span className="wb-pp-tags">
                {busy ? (
                  <span className={`wb-src-pill ${view.pill.tone}`}>
                    {view.pill.tone === 'busy' ? <span className="wb-spin" aria-hidden="true" /> : null}
                    {view.pill.label}
                  </span>
                ) : (
                  <>
                    {view.coding && !view.notVisible ? <span className="wb-src-pill code">Coding</span> : null}
                    {sharedView ? (
                      <span className={`wb-src-pill ${shared?.ended === null ? 'shared' : 'ended'}`}>
                        {sharedView.tag}
                      </span>
                    ) : null}
                    <span className={`wb-src-pill ${TAG_TONE[access]}`}>{access}</span>
                  </>
                )}
              </span>
              <MenuButton>
                <MenuTrigger>
                  <Button
                    type="button"
                    variant="quiet"
                    size="icon-sm"
                    className="wb-pp-row-more"
                    aria-label={`${row.id} actions`}
                    ref={row.isHub ? allowTriggerRef : undefined}
                  >
                    <MoreIcon />
                  </Button>
                </MenuTrigger>
                <MenuContent side="bottom" align="end">
                  {view.canAllowCoding ? (
                    <MenuItem disabled={connecting || connectingNow} onSelect={openAllowCoding}>
                      Allow coding…
                    </MenuItem>
                  ) : null}
                  <MenuItem onSelect={() => onRevealSource(row.id)}>Open in {FILE_MANAGER}</MenuItem>
                  {!row.isHub ? (
                    <MenuItem disabled={connecting} onSelect={() => onRemoveSource(row.id)}>
                      Remove
                    </MenuItem>
                  ) : null}
                  {!row.isHub && view.coding && view.pill.tone !== 'busy' ? (
                    <MenuItem
                      disabled={connecting || connectingNow}
                      onSelect={() => onDeleteFolder(row.hostPath)}
                    >
                      Delete…
                    </MenuItem>
                  ) : null}
                </MenuContent>
              </MenuButton>
            </div>
            {note || sharedView ? (
              <p className="wb-pp-folder-note">
                {note ? <span>{note}</span> : null}
                {sharedView ? <span>{sharedView.line}</span> : null}
              </p>
            ) : null}
            {row.isHub ? allowPopover : null}
          </React.Fragment>
        );
      })}
    </section>
  );
}
