import React, { useEffect, useRef, useState } from 'react';
import { abbreviateHome } from '../../../shared/utils/format';
import type {
  HermesProjectRecord,
  HermesProjectRemoveResult,
  HermesProjectSourcesInspect,
} from '../../../shared/types/hermesProjectTypes';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/ui/menu';
import { ProjectGlyph } from './ProjectGlyph';
import { folderKey, folderRowView } from './codingFolderView';
import { DeleteFolderSheet } from './DeleteFolderSheet';
import { RemoveProjectSheet } from './RemoveProjectSheet';
import { queueCodingChange, useCodingFolders } from './codingFoldersStore';
import { sharedFolderAt, useSharedFoldersOnMac } from './sharedFolderProject';
import { useBuiltinAgentName } from '../useBuiltinAgentName';
import { TrashNotice } from '../TrashNotice';
import { Button } from '../../components/ui/button';
import { StackCapabilityNote, useStackCapability } from '../stackCapabilities';
import { patchProjectInference, type PatchProjectInference } from './useProjects';
import { CodingStatusCallouts } from './CodingStatusCallouts';
import { FolderRows, type FolderRowItem } from './FolderRows';
import { FolderBrowser } from './FolderBrowser';
import { FilePreview, type PreviewTarget } from './FilePreview';
import { ProjectInferenceSection } from './ProjectInferenceSection';
import { Segmented } from '../../components/ui/segmented';
import { FileSearchResults, RecentFiles, recentRows, type ProjectFileRef } from './ProjectFiles';
import { chooseFilesView, noteOpenedFile, useFilesViewChoice, useOpenedFiles, type FilesView } from './openedFiles';
import { Input } from '../../components/ui/input';
import { formatShortcut } from '../../../shared/appCommands';
import { isMacPlatform } from '../useAppShortcuts';

export interface ProjectSourcesRailProps {
  project: HermesProjectRecord | null;
  inspect: HermesProjectSourcesInspect | null;
  connecting: boolean;
  rpcAvailable: boolean;
  onChangeFolder: () => void;
  onChooseFolder: () => void;
  onRevealHub: () => void;
  onRevealSource: (sourceId: string) => void;
  onRefreshIndex: () => void;
  onAddFolder: () => void;
  onRemoveSource: (sourceId: string) => void;
  /** Saves the project's inference pin and updates the project list; defaults to no list. */
  patchInference?: PatchProjectInference;
  /** After **Remove project…** (ADR 0067): the list and the active id main now has. */
  onProjectRemoved?: (result: HermesProjectRemoveResult) => void;
  /** **Check a file…** in the project menu (writing check spec, phase 4); absent hides it. */
  onCheckFile?: () => void;
  /**
   * Puts a main-folder file in the composer as an `@file:` reference (ADR 0078 §6). Absent, as
   * on a project page with no composer, hides **Add to chat**.
   */
  onAddToChat?: (relPath: string) => void;
  /** A file to preview, from the reply's Files line (§7); each new `seq` opens once. */
  previewRequest?: ProjectPreviewRequest | null;
  /** The rail opened `previewRequest`, so a later mount doesn't open it again. */
  onPreviewRequestSeen?: () => void;
  /**
   * Main-folder paths the open chat's write tools touched, newest first: Recent's **From this
   * chat** (ADR 0078 §3). Empty outside a conversation.
   */
  chatFiles?: string[];
  /** ⌘P (§5): each new number focuses the name search once. */
  searchFocusRequest?: number | null;
  /** The rail focused the search for `searchFocusRequest`. */
  onSearchFocusSeen?: () => void;
  /**
   * ADR 0024: how the shown project relates to what is open, e.g. "This chat lives in", with
   * Move… beside it. Null on the project page, where the project is simply the subject.
   */
  role: ProjectRole | null;
}

export interface ProjectPreviewRequest {
  projectId: string;
  sourceId: string;
  relPath: string;
  /** This chat wrote the file. */
  changed: boolean;
  seq: number;
}

export interface ProjectRole {
  label: string;
  onMove?: () => void;
  moveLabel?: string;
  moveDisabledReason?: string | null;
}

function RoleLine({ role }: { role: ProjectRole }) {
  return (
    <div className="wb-insp-role">
      <span>{role.label}</span>
      {role.onMove ? (
        <button
          type="button"
          className="wb-link"
          disabled={Boolean(role.moveDisabledReason)}
          title={role.moveDisabledReason ?? undefined}
          onClick={role.onMove}
        >
          {role.moveLabel ?? 'Move…'}
        </button>
      ) : null}
    </div>
  );
}

const NO_FILES: string[] = [];

const VIEW_OPTIONS = [
  { value: 'recent' as const, label: 'Recent' },
  { value: 'all' as const, label: 'All files' },
];

export const ProjectSourcesRail: React.FC<ProjectSourcesRailProps> = ({
  project,
  inspect,
  connecting,
  rpcAvailable,
  onChangeFolder,
  onChooseFolder,
  onRevealHub,
  onRevealSource,
  onRefreshIndex,
  onAddFolder,
  onRemoveSource,
  patchInference = patchProjectInference,
  onProjectRemoved,
  onCheckFile,
  onAddToChat,
  previewRequest = null,
  onPreviewRequestSeen,
  chatFiles = NO_FILES,
  searchFocusRequest = null,
  onSearchFocusSeen,
  role,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const coding = useCodingFolders();
  const sharedFolders = useSharedFoldersOnMac();
  const agentName = useBuiltinAgentName();
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [trashNotice, setTrashNotice] = useState<string | null>(null);
  const hostFolders = useStackCapability('hostFolders');
  // The folder whose files the tab lists (ADR 0078 §4); kept per project so a switch closes it.
  const [browsing, setBrowsing] = useState<{ projectId: string; sourceId: string; label: string } | null>(
    null
  );
  // Another project, or none, closes the browser, so coming back shows the folder list.
  if (browsing && browsing.projectId !== project?.id) setBrowsing(null);
  // A file shown over the list (§6). The list stays mounted underneath, so Back returns to the
  // same folder level.
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  if (preview && preview.projectId !== project?.id) setPreview(null);
  const [seenSeq, setSeenSeq] = useState<number | null>(null);
  if (previewRequest && previewRequest.seq !== seenSeq) {
    setSeenSeq(previewRequest.seq);
    if (previewRequest.projectId === project?.id) {
      const row = inspect?.sources.find((source) => source.id === previewRequest.sourceId);
      setPreview({
        projectId: previewRequest.projectId,
        sourceId: previewRequest.sourceId,
        relPath: previewRequest.relPath,
        sourceLabel: row && !row.isHub ? row.id : project.name,
        changed: previewRequest.changed,
      });
    }
  }
  const seenRef = useRef(onPreviewRequestSeen);
  seenRef.current = onPreviewRequestSeen;
  useEffect(() => {
    if (seenSeq !== null) seenRef.current?.();
  }, [seenSeq]);

  // Name search (§5). ⌘P closes a preview so the field shows, then focuses it.
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const [searchProjectId, setSearchProjectId] = useState(project?.id ?? null);
  if (searchProjectId !== (project?.id ?? null)) {
    setSearchProjectId(project?.id ?? null);
    setQuery('');
  }
  const [seenFocus, setSeenFocus] = useState<number | null>(null);
  if (searchFocusRequest !== null && searchFocusRequest !== seenFocus) {
    setSeenFocus(searchFocusRequest);
    setPreview(null);
  }
  const focusSeenRef = useRef(onSearchFocusSeen);
  focusSeenRef.current = onSearchFocusSeen;
  useEffect(() => {
    if (seenFocus === null) return;
    searchRef.current?.focus();
    searchRef.current?.select();
    focusSeenRef.current?.();
  }, [seenFocus]);

  // Recent or All files (§2): the user's pick for this project, else Recent when it has rows.
  const viewChoice = useFilesViewChoice(project?.id ?? null);
  const opened = useOpenedFiles(project?.id ?? null);

  if (!project) {
    return (
      <div className="wb-insp-pane">
        {role ? <RoleLine role={role} /> : null}
        <p className={role ? 'wb-empty wb-insp-empty' : 'wb-empty wb-insp-empty is-alone'}>
          {role?.onMove
            ? 'No project. Chat still works without a folder. Move it to a project to give it files and sources.'
            : 'No folder bound. Chat still works. Choose a project to attach sources.'}
        </p>
        {role?.onMove ? null : hostFolders ? (
          <div className="wb-insp-actions">
            <Button variant="secondary" size="sm" type="button" onClick={onChooseFolder}>
              Choose folder…
            </Button>
          </div>
        ) : (
          <StackCapabilityNote capability="hostFolders" size="sm" />
        )}
      </div>
    );
  }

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
  const addToChatFor = (sourceId: string) =>
    onAddToChat && sourceId === hubId ? (relPath: string) => addToChat({ sourceId, relPath }) : undefined;

  const sourceLabel = (sourceId: string) => (sourceId === hubId ? project.name : sourceId);
  /** Opens a file's preview from the panel, which counts it under You opened. */
  const openPreview = (file: ProjectFileRef) => {
    noteOpenedFile(project.id, file.sourceId, file.relPath);
    setPreview({
      projectId: project.id,
      ...file,
      sourceLabel: sourceLabel(file.sourceId),
      changed: file.sourceId === hubId && chatFiles.includes(file.relPath),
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
  // Before the folders load there's no main-folder id yet; the chat's files still count, so the
  // tab doesn't open on All files and then jump to Recent.
  const hasRecent = recent.chat.length > 0 || recent.opened.length > 0 || (!hubId && chatFiles.length > 0);
  const view: FilesView =
    viewChoice ?? (browsing || !hasRecent ? 'all' : 'recent');
  const searching = hostFolders && query.trim() !== '';
  const isMac = isMacPlatform();

  return (
    <div className="wb-insp-pane">
      {preview ? (
        <FilePreview
          target={preview}
          onBack={() => setPreview(null)}
          onAddToChat={addToChatFor(preview.sourceId)}
        />
      ) : null}
      <div className="wb-insp-under" hidden={preview !== null}>
        {role ? <RoleLine role={role} /> : null}
        <div className="wb-insp-ident">
          <ProjectGlyph project={project} pin />
          <span>
            <span className="who-name" title={project.name}>
              {project.name}
            </span>
            <button
              type="button"
              className="who-meta mono"
              title={`Open ${abbreviateHome(project.hostPath)} in Finder`}
              onClick={onRevealHub}
            >
              {abbreviateHome(project.hostPath)}
            </button>
          </span>
          <div className="wb-insp-more">
            <Menu open={menuOpen} onOpenChange={setMenuOpen}>
              <MenuTrigger>
                <Button type="button" variant="quiet" size="icon-sm" aria-label="Project actions">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                    <circle cx="7" cy="3" r="0.9" />
                    <circle cx="7" cy="7" r="0.9" />
                    <circle cx="7" cy="11" r="0.9" />
                  </svg>
                </Button>
              </MenuTrigger>
              <MenuContent side="bottom" align="end">
                <MenuItem disabled={connecting} onSelect={onChangeFolder}>
                  Change folder
                </MenuItem>
                <MenuItem onSelect={onRevealHub}>Open in Finder</MenuItem>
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
            </Menu>
          </div>
        </div>

        {!rpcAvailable ? (
          <p className="wb-warn">Folder connected; project RPC unavailable.</p>
        ) : null}

        {trashNotice ? <TrashNotice notice={trashNotice} onDismiss={() => setTrashNotice(null)} iconDismiss /> : null}
        <CodingStatusCallouts
          project={project}
          inspect={inspect}
          rows={rows}
          connecting={connecting}
          onAddFolder={onAddFolder}
          onRefreshIndex={onRefreshIndex}
          onRemoveSource={onRemoveSource}
        />

        {hostFolders ? (
          <div className="wb-files-search">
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
                // Clearing the search is Escape's job here, not closing the inspector.
                event.preventDefault();
                setQuery('');
              }}
            />
            <kbd aria-hidden="true">{formatShortcut('find-file', isMac)}</kbd>
          </div>
        ) : null}

        {searching ? <FileSearchResults {...fileList} query={query} projectName={project.name} /> : null}

        <div className="wb-insp-under" hidden={searching}>
          {hostFolders ? (
            <Segmented<FilesView>
              className="wb-files-views"
              size="sm"
              aria-label="Files"
              options={VIEW_OPTIONS}
              value={view}
              onChange={(next) => chooseFilesView(project.id, next)}
            />
          ) : null}

          {hostFolders && view === 'recent' ? (
            <RecentFiles {...fileList} chatFiles={chatFiles} opened={opened} />
          ) : null}

          <div className="wb-insp-under" hidden={view !== 'all'}>
            {browsing && browsing.projectId === project.id ? (
              <FolderBrowser
                key={browsing.sourceId}
                projectId={project.id}
                sourceId={browsing.sourceId}
                label={browsing.label}
                onExit={() => setBrowsing(null)}
                onPreview={(relPath) => openPreview({ sourceId: browsing.sourceId, relPath })}
                onAddToChat={addToChatFor(browsing.sourceId)}
                onOpened={(relPath) => noteOpenedFile(project.id, browsing.sourceId, relPath)}
              />
            ) : (
              <FolderRows
                project={project}
                rows={rows}
                connecting={connecting}
                onAddFolder={onAddFolder}
                onRevealSource={onRevealSource}
                onRemoveSource={onRemoveSource}
                onDeleteFolder={setDeleteTarget}
                onBrowse={
                  hostFolders
                    ? (row) => {
                        chooseFilesView(project.id, 'all');
                        setBrowsing({
                          projectId: project.id,
                          sourceId: row.id,
                          label: sourceLabel(row.id),
                        });
                      }
                    : undefined
                }
              />
            )}
          </div>
        </div>

        <ProjectInferenceSection
          key={project.id}
          project={project}
          connecting={connecting}
          patchInference={patchInference}
        />
      </div>
      <DeleteFolderSheet
        hostPath={deleteTarget}
        projectName={project.name}
        onClose={() => setDeleteTarget(null)}
        onDeleted={(name) => {
          setDeleteTarget(null);
          setTrashNotice(`Moved ${name} to the Trash.`);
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
