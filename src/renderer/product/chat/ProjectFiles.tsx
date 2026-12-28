import React, { useEffect, useState } from 'react';
import { Badge } from '@boundaryapp/ui/badge';
import type { HermesProjectFileSearchMatch } from '../../../shared/types/hermesProjectTypes';
import { changedLabel, ProjectFileRow } from './ProjectFileRow';
import type { OpenedFile } from './openedFiles';
import { FILE_CHANGED, FROM_THIS_CHAT, MATCHING_FILES, YOU_OPENED, noFileMatches, showMore } from './chatLabels';

/** A file in one of the project's folders. */
export interface ProjectFileRef {
  sourceId: string;
  relPath: string;
}

/** Rows each Recent group shows before **Show N more** (ADR 0078 §3). */
const RECENT_ROWS_SHOWN = 8;

/** How long typing pauses before a name search runs. */
export const SEARCH_DELAY_MS = 150;

interface FileListProps {
  projectId: string;
  /** The folder's name for a source, shown before an added folder's paths. */
  sourceLabel: (sourceId: string) => string;
  hubId: string | null;
  onPreview: (file: ProjectFileRef) => void;
  /** Puts a main-folder file in the composer; absent hides **Add to chat**. */
  onAddToChat?: (file: ProjectFileRef) => void;
  /** Open in the default app, from a row; the panel counts it as opened. */
  onOpened: (file: ProjectFileRef) => void;
}

interface Row extends ProjectFileRef {
  meta: React.ReactNode;
}

/** Where a file is: its folder, after the added folder's name when it isn't the main one. */
function whereOf(file: ProjectFileRef, hubId: string | null, sourceLabel: (sourceId: string) => string): string {
  const dir = file.relPath.split('/').slice(0, -1).join('/');
  return [file.sourceId === hubId ? '' : sourceLabel(file.sourceId), dir].filter(Boolean).join('/');
}

function FileList({
  label,
  rows,
  projectId,
  sourceLabel,
  hubId,
  onPreview,
  onAddToChat,
  onOpened,
}: FileListProps & { label: string; rows: Row[] }) {
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null);

  const openFile = (file: ProjectFileRef, name: string, reveal: boolean) => {
    setNotice(null);
    void window.electronAPI.projects.openFile({ projectId, ...file, reveal }).then((result) => {
      if (!result.success) setNotice({ text: result.error ?? `${name} could not be opened.`, warn: true });
      else if (!reveal) onOpened(file);
    });
  };

  return (
    <>
      {notice ? (
        <p className={notice.warn ? 'wb-warn' : 'wb-browse-note'} role="status">
          {notice.text}
        </p>
      ) : null}
      <ul className="wb-browse-list" aria-label={label}>
        {rows.map((row) => {
          const file = { sourceId: row.sourceId, relPath: row.relPath };
          const name = row.relPath.split('/').pop() ?? row.relPath;
          return (
            <li key={`${row.sourceId}:${row.relPath}`} className="wb-browse-row">
              <ProjectFileRow
                name={name}
                where={whereOf(file, hubId, sourceLabel)}
                meta={row.meta}
                onPreview={() => onPreview(file)}
                onAddToChat={
                  onAddToChat && row.sourceId === hubId
                    ? () => {
                        onAddToChat(file);
                        setNotice({ text: `Added ${name} to the message.`, warn: false });
                      }
                    : undefined
                }
                onOpen={() => openFile(file, name, false)}
                onReveal={() => openFile(file, name, true)}
              />
            </li>
          );
        })}
      </ul>
    </>
  );
}

function RecentGroup({ title, rows, ...list }: FileListProps & { title: string; rows: Row[] }) {
  const [showAll, setShowAll] = useState(false);
  if (rows.length === 0) return null;
  const shown = showAll ? rows : rows.slice(0, RECENT_ROWS_SHOWN);
  return (
    <section className="wb-files-group">
      <h3 className="wb-files-group-head">{title}</h3>
      <FileList {...list} label={title} rows={shown} />
      {rows.length > shown.length ? (
        <button type="button" className="wb-browse-more" onClick={() => setShowAll(true)}>
          {showMore(rows.length - shown.length)}
        </button>
      ) : null}
    </section>
  );
}

export interface RecentFilesProps extends FileListProps {
  /** Main-folder paths this chat's write tools touched, newest first. */
  chatFiles: string[];
  opened: OpenedFile[];
}

/** The rows Recent would show; both empty means the tab opens on All files. */
export function recentRows(
  chatFiles: string[],
  opened: OpenedFile[],
  hubId: string | null
): { chat: ProjectFileRef[]; opened: OpenedFile[] } {
  const chat = hubId ? chatFiles.map((relPath) => ({ sourceId: hubId, relPath })) : [];
  // A file this chat changed is listed there, not again under You opened.
  const inChat = new Set(chat.map((file) => file.relPath));
  return {
    chat,
    opened: opened.filter((file) => file.sourceId !== hubId || !inChat.has(file.relPath)),
  };
}

/** Recent (ADR 0078 §3): what this chat changed, then what the user opened from the panel. */
export function RecentFiles({ chatFiles, opened, ...list }: RecentFilesProps) {
  const rows = recentRows(chatFiles, opened, list.hubId);
  return (
    <div className="wb-browse">
      <RecentGroup
        {...list}
        title={FROM_THIS_CHAT}
        rows={rows.chat.map((file) => ({ ...file, meta: <Badge variant="brand">{FILE_CHANGED}</Badge> }))}
      />
      <RecentGroup
        {...list}
        title={YOU_OPENED}
        rows={rows.opened.map((file) => ({ ...file, meta: changedLabel(file.at) }))}
      />
    </div>
  );
}

type Search =
  | { state: 'searching' }
  | { state: 'refreshing'; matches: HermesProjectFileSearchMatch[]; total: number; truncated: boolean }
  | { state: 'error'; error: string }
  | { state: 'ready'; matches: HermesProjectFileSearchMatch[]; total: number; truncated: boolean };

export interface FileSearchResultsProps extends FileListProps {
  query: string;
  projectName: string;
}

/** Name search across every folder of the project (ADR 0078 §5): the top 12, with their folder. */
export function FileSearchResults({ query, projectName, ...list }: FileSearchResultsProps) {
  const { projectId } = list;
  const [search, setSearch] = useState<Search>({ state: 'searching' });
  const trimmed = query.trim();

  useEffect(() => {
    let current = true;
    // The last results stay until the next ones arrive, so typing doesn't blank the list.
    setSearch((previous) =>
      previous.state === 'ready' || previous.state === 'refreshing'
        ? { ...previous, state: 'refreshing' }
        : { state: 'searching' }
    );
    const timer = setTimeout(() => {
      void window.electronAPI.projects.searchFiles({ projectId, query: trimmed }).then((result) => {
        if (!current) return;
        setSearch(
          result.success
            ? {
                state: 'ready',
                matches: result.matches ?? [],
                total: result.total ?? 0,
                truncated: Boolean(result.truncated),
              }
            : { state: 'error', error: result.error ?? 'Search did not run.' }
        );
      });
    }, SEARCH_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [projectId, trimmed]);

  const shown = search.state === 'refreshing' ? { ...search, state: 'ready' as const } : search;
  return (
    <div className="wb-browse" aria-live="polite" aria-busy={search.state === 'refreshing' || undefined}>
      {search.state === 'searching' ? <p className="wb-browse-note">Searching…</p> : null}
      {search.state === 'error' ? <p className="wb-warn">{search.error}</p> : null}
      {shown.state === 'ready' && shown.matches.length === 0 ? (
        <p className="wb-browse-note">
          {noFileMatches(trimmed)} Search looks at file names in every folder of {projectName}, not
          what the files say.
        </p>
      ) : null}
      {shown.state === 'ready' && shown.matches.length > 0 ? (
        <>
          <h3 className="wb-files-group-head">
            {shown.total} {shown.total === 1 ? 'match' : 'matches'}
            {shown.total > shown.matches.length ? <span>Top {shown.matches.length}</span> : null}
          </h3>
          <FileList
            {...list}
            label={MATCHING_FILES}
            rows={shown.matches.map((match) => ({ ...match, meta: changedLabel(match.modifiedMs) }))}
          />
          {shown.total > shown.matches.length ? (
            <p className="wb-browse-note">Keep typing to narrow it down.</p>
          ) : null}
        </>
      ) : null}
      {shown.state === 'ready' && shown.truncated ? (
        <p className="wb-browse-note">This project has too many files to search them all; some folders were left out.</p>
      ) : null}
    </div>
  );
}
