import React, { useEffect, useRef, useState } from 'react';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type {
  HermesProjectRecord,
  HermesProjectRemoveResult,
  HermesProjectSourcesInspect,
} from '../../../shared/types/hermesProjectTypes';
import { formatShortcut } from '../../../shared/appCommands';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { MenuContent, MenuItem, MenuTrigger } from '../../components/ui/menu';
import { Segmented } from '../../components/ui/segmented';
import { TrashNotice } from '../TrashNotice';
import { useBuiltinAgentName, useStoredAgents } from '../useBuiltinAgentName';
import { isMacPlatform } from '../useAppShortcuts';
import { StackCapabilityNote, useStackCapability } from '../stackCapabilities';
import { RailChatRow } from './RailChatRow';
import { CodingStatusCallouts } from './CodingStatusCallouts';
import { FolderBrowser } from './FolderBrowser';
import type { PreviewTarget } from './FilePreview';
import { FolderRows, MenuButton, type FolderRowItem } from './FolderRows';
import { FileSearchResults, RecentFiles, recentRows, type ProjectFileRef } from './ProjectFiles';
import { DeleteFolderSheet } from './DeleteFolderSheet';
import { RemoveProjectSheet } from './RemoveProjectSheet';
import { folderKey, folderRowView } from './codingFolderView';
import { queueCodingChange, useCodingFolders } from './codingFoldersStore';
import { sharedFolderAt, useSharedFoldersOnMac } from './sharedFolderProject';
import { chooseFilesView, noteOpenedFile, useFilesViewChoice, useOpenedFiles, type FilesView } from './openedFiles';
import { findRunningTurn, useRunningTurns } from './runningTurns';
import { ChevronIcon, FolderIcon, MoreIcon, PlusIcon } from './panelIcons';
import { RAIL_HERMES_LIMIT } from './ChatRail';
import './projectPanel.css';
import { FILE_MANAGER, TRASH } from '../thisHost';

/** A file the panel asks the right panel to preview (ADR 0078 §6, quiet start decision 11). */
export interface ProjectFilePreview extends PreviewTarget {
  /** The file is in the project's main folder, so Add to chat can name it. */
  inHub: boolean;
}

export interface ProjectPanelChats {
  /** The project's chats with the built-in agent, newest first. */
  chats: HermesChatThreadSummary[];
  /** The open conversation, or null when the chat area shows something else. */
  activeThreadId: string | null;
  sameChat: (a: string | null | undefined, b: string | null | undefined) => boolean;
  loading: boolean;
  onOpenThread: (id: string) => void;
  onNewChat: () => void;
  /** All chats, filtered to this project. */
  onOpenAllChats: () => void;
}

export interface ProjectPanelProps {
  project: HermesProjectRecord;
  inspect: HermesProjectSourcesInspect | null;
  connecting: boolean;
  rpcAvailable: boolean;
  chats: ProjectPanelChats;
  onChangeFolder: () => void;
  onRevealHub: () => void;
  onRevealSource: (sourceId: string) => void;
  onRefreshIndex: () => void;
  onAddFolder: () => void;
  onRemoveSource: (sourceId: string) => void;
  /** After **Remove project…** (ADR 0067): the list and the active id main now has. */
  onProjectRemoved?: (result: HermesProjectRemoveResult) => void;
  /** **Check a file…** in the project menu (writing check spec, phase 4); absent hides it. */
  onCheckFile?: () => void;
  /** Puts a main-folder file in the open chat's composer; absent hides **Add to chat**. */
  onAddToChat?: (relPath: string) => void;
  /** Opens a file's preview in the right panel. */
  onPreview: (file: ProjectFilePreview) => void;
  /** Main-folder paths the open chat's write tools touched, newest first (ADR 0078 §3). */
  chatFiles?: string[];
  /** ⌘P (ADR 0084 §8): each new number focuses the name search once. */
  searchFocusRequest?: number | null;
  onSearchFocusSeen?: () => void;
}

const NO_FILES: string[] = [];

const VIEW_OPTIONS = [
  { value: 'recent' as const, label: 'Recent' },
  { value: 'all' as const, label: 'All files' },
];

function SectionLabel({ children, end }: { children: React.ReactNode; end?: React.ReactNode }) {
  return (
    <div className="wb-sect wb-pp-label">
      <span className="wb-pp-label-text">{children}</span>
      {end}
    </div>
  );
}

function ChatsSection({ project, chats }: { project: HermesProjectRecord; chats: ProjectPanelChats }) {
  const agents = useStoredAgents();
  const newChatKeys = formatShortcut('new-chat', isMacPlatform());
  const runningTurns = useRunningTurns();
  const shown = chats.chats.slice(0, RAIL_HERMES_LIMIT);
  return (
    <section className="wb-pp-sect" aria-label="Chats">
      <SectionLabel
        end={
          <>
            <span className="wb-sect-kbd" aria-hidden="true">
              {newChatKeys}
            </span>
            <Button
              type="button"
              variant="quiet"
              size="icon-sm"
              className="wb-pp-add"
              title={`New chat (${newChatKeys})`}
              aria-label={`New chat in ${project.name}`}
              onClick={chats.onNewChat}
            >
              <PlusIcon />
            </Button>
          </>
        }
      >
        Chats
      </SectionLabel>
      {shown.length === 0 && !chats.loading ? (
        <p className="wb-rail-empty">
          No chats in {project.name} yet.{' '}
          <button type="button" onClick={chats.onNewChat}>
            Start one
          </button>
        </p>
      ) : null}
      {shown.map((thread) => (
        <RailChatRow
          key={thread.id}
          thread={thread}
          agents={agents}
          on={chats.sameChat(thread.id, chats.activeThreadId)}
          turn={findRunningTurn(runningTurns, thread.id, chats.sameChat)}
          onOpen={chats.onOpenThread}
        />
      ))}
      {chats.chats.length > 0 ? (
        <button
          type="button"
          className="wb-link-row is-tight"
          title={`All chats in ${project.name}`}
          onClick={chats.onOpenAllChats}
        >
          All chats in {project.name}…
        </button>
      ) : null}
    </section>
  );
}

/**
 * A project's left panel below the scope header (ADR 0084 §2, quiet start decision 4): Chats,
 * Files (Recent and All files, ADR 0078 §2–5), the project warnings (decision 19) and Folders.
 * The model footer is `ProjectInferenceSection`, drawn by the panel under its scroll area.
 */
export const ProjectPanel: React.FC<ProjectPanelProps> = ({
  project,
  inspect,
  connecting,
  rpcAvailable,
  chats,
  onChangeFolder,
  onRevealHub,
  onRevealSource,
  onRefreshIndex,
  onAddFolder,
  onRemoveSource,
  onProjectRemoved,
  onCheckFile,
  onAddToChat,
  onPreview,
  chatFiles = NO_FILES,
  searchFocusRequest = null,
  onSearchFocusSeen,
}) => {
  const coding = useCodingFolders();
  const sharedFolders = useSharedFoldersOnMac();
  const agentName = useBuiltinAgentName();
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [trashNotice, setTrashNotice] = useState<string | null>(null);
  const hostFolders = useStackCapability('hostFolders');
  // The folder All files lists (ADR 0078 §4); another project closes it.
  const [browsing, setBrowsing] = useState<{ projectId: string; sourceId: string; label: string } | null>(
    null
  );
  if (browsing && browsing.projectId !== project.id) setBrowsing(null);

  // Name search (§5).
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const [searchProjectId, setSearchProjectId] = useState(project.id);
  if (searchProjectId !== project.id) {
    setSearchProjectId(project.id);
    setQuery('');
  }
  const [seenFocus, setSeenFocus] = useState<number | null>(null);
  if (searchFocusRequest !== null && searchFocusRequest !== seenFocus) setSeenFocus(searchFocusRequest);
  const focusSeenRef = useRef(onSearchFocusSeen);
  focusSeenRef.current = onSearchFocusSeen;
  useEffect(() => {
    if (seenFocus === null) return;
    searchRef.current?.focus();
    searchRef.current?.select();
    focusSeenRef.current?.();
  }, [seenFocus]);

  const viewChoice = useFilesViewChoice(project.id);
  const opened = useOpenedFiles(project.id);

  const rows: FolderRowItem[] = (inspect?.sources ?? []).map((row) => ({
    row,
    view: folderRowView(row, project, {
      grants: coding.grants,
      pending: coding.pending,
      managed: coding.managed,
      agentName,
    }),
    shared: sharedFolderAt(row.hostPath, sharedFolders),
  }));
  const canRefresh = (inspect?.sources.some((row) => !row.isHub) ?? false) && !connecting;

  const turnOffCoding = () => {
    void queueCodingChange([folderKey(project.hostPath)], (stopRunningTask) =>
      window.electronAPI.codingFolders.setProjectFolder({
        projectId: project.id,
        enabled: false,
        stopRunningTask,
      })
    );
  };

  // Add to chat names a path in the session's working folder, which is the main folder; added
  // folders aren't under it, so their files can't be added.
  const hubId = inspect?.sources.find((row) => row.isHub)?.id ?? null;
  const addToChat = (file: ProjectFileRef) => {
    noteOpenedFile(project.id, file.sourceId, file.relPath);
    onAddToChat?.(file.relPath);
  };
  const sourceLabel = (sourceId: string) => (sourceId === hubId ? project.name : sourceId);
  /** Opens a file's preview in the right panel, which counts it under You opened. */
  const openPreview = (file: ProjectFileRef) => {
    noteOpenedFile(project.id, file.sourceId, file.relPath);
    const inHub = file.sourceId === hubId;
    onPreview({
      projectId: project.id,
      ...file,
      sourceLabel: sourceLabel(file.sourceId),
      changed: inHub && chatFiles.includes(file.relPath),
      inHub,
    });
  };
  const fileList = {
    projectId: project.id,
    sourceLabel,
    hubId,
    onPreview: openPreview,
    onAddToChat: onAddToChat ? addToChat : undefined,
    onOpened: (file: ProjectFileRef) => noteOpenedFile(project.id, file.sourceId, file.relPath),
  };

  const recent = recentRows(chatFiles, opened, hubId);
  // Before the folders load there's no main-folder id yet; the chat's files still count, so
  // Files doesn't open on All files and then jump to Recent.
  const hasRecent = recent.chat.length > 0 || recent.opened.length > 0 || (!hubId && chatFiles.length > 0);
  const view: FilesView = viewChoice ?? (browsing || !hasRecent ? 'all' : 'recent');
  const searching = hostFolders && query.trim() !== '';
  const isMac = isMacPlatform();
  const browse = (sourceId: string) => {
    chooseFilesView(project.id, 'all');
    setBrowsing({ projectId: project.id, sourceId, label: sourceLabel(sourceId) });
  };

  const projectMenu = (
    <MenuButton>
      <MenuTrigger>
        <Button type="button" variant="quiet" size="icon-sm" className="wb-pp-add" aria-label="Project actions">
          <MoreIcon />
        </Button>
      </MenuTrigger>
      <MenuContent side="bottom" align="end">
        <MenuItem disabled={connecting} onSelect={onChangeFolder}>
          Change folder
        </MenuItem>
        <MenuItem onSelect={onRevealHub}>Open in {FILE_MANAGER}</MenuItem>
        {onCheckFile ? <MenuItem onSelect={onCheckFile}>Check a file…</MenuItem> : null}
        {project.codingEnabled && coding.managed ? (
          <MenuItem disabled={connecting} onSelect={turnOffCoding}>
            Turn off coding
          </MenuItem>
        ) : null}
        {canRefresh ? <MenuItem onSelect={onRefreshIndex}>Refresh index</MenuItem> : null}
        <MenuItem disabled={connecting} onSelect={() => setRemoveOpen(true)}>
          Remove project…
        </MenuItem>
      </MenuContent>
    </MenuButton>
  );

  return (
    <div className="wb-pp">
      <ChatsSection project={project} chats={chats} />

      <section className="wb-pp-sect" aria-label="Files">
        <SectionLabel
          end={
            hostFolders ? (
              <kbd className="wb-sect-kbd" aria-hidden="true">
                {formatShortcut('find-file', isMac)}
              </kbd>
            ) : null
          }
        >
          Files
        </SectionLabel>
        {hostFolders ? (
          <>
            <div className="wb-files-search wb-pp-search">
              <Input
                ref={searchRef}
                className="wb-files-search-input"
                type="search"
                size="sm"
                value={query}
                placeholder={`Find a file in ${project.name}`}
                aria-label={`Find a file in ${project.name}`}
                aria-keyshortcuts={isMac ? 'Meta+P' : 'Control+P'}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || query === '') return;
                  // Clearing the search is Escape's job here, not hiding the panel.
                  event.preventDefault();
                  setQuery('');
                }}
              />
            </div>
            {searching ? <FileSearchResults {...fileList} query={query} projectName={project.name} /> : null}
            <div className="wb-insp-under" hidden={searching}>
              <Segmented<FilesView>
                className="wb-files-views wb-pp-views"
                size="sm"
                aria-label="Files"
                options={VIEW_OPTIONS}
                value={view}
                onChange={(next) => chooseFilesView(project.id, next)}
              />
              {view === 'recent' ? (
                hasRecent ? (
                  <RecentFiles {...fileList} chatFiles={chatFiles} opened={opened} />
                ) : (
                  <p className="wb-rail-empty">Files the agents change and the files you open show up here.</p>
                )
              ) : browsing ? (
                <FolderBrowser
                  key={browsing.sourceId}
                  projectId={project.id}
                  sourceId={browsing.sourceId}
                  label={browsing.label}
                  onExit={() => setBrowsing(null)}
                  onPreview={(relPath) => openPreview({ sourceId: browsing.sourceId, relPath })}
                  onAddToChat={
                    onAddToChat && browsing.sourceId === hubId
                      ? (relPath) => addToChat({ sourceId: browsing.sourceId, relPath })
                      : undefined
                  }
                  onOpened={(relPath) => noteOpenedFile(project.id, browsing.sourceId, relPath)}
                />
              ) : rows.length === 0 ? (
                <p className="wb-rail-empty">No folders to list yet.</p>
              ) : (
                <ul className="wb-browse-list" aria-label="Folders to list">
                  {rows.map(({ row }) => (
                    <li key={row.id}>
                      <button
                        type="button"
                        className="wb-pp-file"
                        title={`Show files in ${row.id}`}
                        onClick={() => browse(row.id)}
                      >
                        <FolderIcon />
                        <span className="wb-pp-file-name">{sourceLabel(row.id)}</span>
                        <ChevronIcon />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        ) : (
          <StackCapabilityNote capability="hostFolders" size="sm" />
        )}
      </section>

      {!rpcAvailable ? <p className="wb-warn">Folder connected; project RPC unavailable.</p> : null}
      {trashNotice ? <TrashNotice notice={trashNotice} onDismiss={() => setTrashNotice(null)} iconDismiss /> : null}

      {/* The project warnings and coding callouts sit above Folders (quiet start decision 19). */}
      <CodingStatusCallouts
        project={project}
        inspect={inspect}
        rows={rows}
        connecting={connecting}
        onAddFolder={onAddFolder}
        onRefreshIndex={onRefreshIndex}
        onRemoveSource={onRemoveSource}
      />
      <FolderRows
        project={project}
        rows={rows}
        connecting={connecting}
        onAddFolder={onAddFolder}
        onRevealSource={onRevealSource}
        onRemoveSource={onRemoveSource}
        onDeleteFolder={setDeleteTarget}
        projectMenu={projectMenu}
      />

      <DeleteFolderSheet
        hostPath={deleteTarget}
        projectName={project.name}
        onClose={() => setDeleteTarget(null)}
        onDeleted={(name) => {
          setDeleteTarget(null);
          setTrashNotice(`Moved ${name} to the ${TRASH}.`);
        }}
      />
      <RemoveProjectSheet
        project={removeOpen ? project : null}
        onClose={() => setRemoveOpen(false)}
        onRemoved={(result) => {
          setRemoveOpen(false);
          onProjectRemoved?.(result);
        }}
      />
    </div>
  );
};
