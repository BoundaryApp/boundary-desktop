import React, { useEffect, useState } from 'react';
import type {
  HermesProjectFolderEntry,
  HermesProjectFolderResult,
} from '../../../shared/types/hermesProjectTypes';
import { changedLabel, FolderIcon, ProjectFileRow } from './ProjectFileRow';
import { HIDDEN_SHOWN, HIDDEN_TOGGLE, hiddenItems, showMore } from './chatLabels';
import { FILE_MANAGER } from '../thisHost';

/** Rows shown before **Show N more** (ADR 0078 §4). */
export const FOLDER_ROWS_SHOWN = 40;

export interface FolderBrowserProps {
  projectId: string;
  sourceId: string;
  /** The folder's name in the breadcrumbs. */
  label: string;
  /** **Folders** in the breadcrumbs: back to the project's folder list. */
  onExit: () => void;
  /** A file's name opens it in the panel's preview (ADR 0078 §6). */
  onPreview: (relPath: string) => void;
  /** Puts a file in the composer; absent hides **Add to chat**. */
  onAddToChat?: (relPath: string) => void;
  /** A file opened in its default app, for Recent's You opened. */
  onOpened?: (relPath: string) => void;
}

type Listing =
  | { state: 'loading' }
  | { state: 'error'; error: string }
  | { state: 'ready'; entries: HermesProjectFolderEntry[]; hidden: number; truncated: boolean };

/** One level of a project folder at a time, inside the Project tab (ADR 0078 §4). */
export function FolderBrowser({
  projectId,
  sourceId,
  label,
  onExit,
  onPreview,
  onAddToChat,
  onOpened,
}: FolderBrowserProps) {
  const [parts, setParts] = useState<string[]>([]);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [listing, setListing] = useState<Listing>({ state: 'loading' });
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null);
  const relPath = parts.join('/');

  useEffect(() => {
    let current = true;
    setListing({ state: 'loading' });
    void window.electronAPI.projects
      .listFolder({ projectId, sourceId, relPath, includeHidden })
      .then((result: HermesProjectFolderResult) => {
        if (!current) return;
        setListing(
          result.success
            ? {
                state: 'ready',
                entries: result.entries ?? [],
                hidden: result.hidden ?? 0,
                truncated: Boolean(result.truncated),
              }
            : { state: 'error', error: result.error ?? 'This folder could not be listed.' }
        );
      });
    return () => {
      current = false;
    };
  }, [projectId, sourceId, relPath, includeHidden]);

  const goTo = (next: string[]) => {
    setParts(next);
    setShowAll(false);
    setIncludeHidden(false);
    setNotice(null);
  };

  const pathOf = (name: string) => [...parts, name].join('/');

  const openFile = (name: string, reveal: boolean) => {
    setNotice(null);
    void window.electronAPI.projects
      .openFile({ projectId, sourceId, relPath: pathOf(name), reveal })
      .then((result) => {
        if (!result.success) setNotice({ text: result.error ?? `${name} could not be opened.`, warn: true });
        else if (!reveal) onOpened?.(pathOf(name));
      });
  };

  const entries = listing.state === 'ready' ? listing.entries : [];
  const shown = showAll ? entries : entries.slice(0, FOLDER_ROWS_SHOWN);

  return (
    <div className="wb-browse">
      <nav className="wb-browse-crumbs" aria-label="Folder path">
        <button type="button" onClick={onExit}>
          Folders
        </button>
        {[label, ...parts].map((name, i) => {
          const isCurrent = i === parts.length;
          return (
            <React.Fragment key={`${i}:${name}`}>
              <span aria-hidden="true">/</span>
              <button
                type="button"
                className={isCurrent ? 'is-current' : undefined}
                aria-current={isCurrent ? 'location' : undefined}
                onClick={() => goTo(parts.slice(0, i))}
              >
                {name}
              </button>
            </React.Fragment>
          );
        })}
      </nav>

      {notice ? (
        <p className={notice.warn ? 'wb-warn' : 'wb-browse-note'} role="status">
          {notice.text}
        </p>
      ) : null}

      {listing.state === 'loading' ? <p className="wb-browse-note">Loading…</p> : null}
      {listing.state === 'error' ? <p className="wb-warn">{listing.error}</p> : null}
      {listing.state === 'ready' && entries.length === 0 ? (
        <p className="wb-browse-note">This folder is empty.</p>
      ) : null}

      {shown.length > 0 ? (
        <ul className="wb-browse-list" aria-label={parts[parts.length - 1] ?? label}>
          {shown.map((entry) => (
            <li key={entry.name} className="wb-browse-row">
              {entry.kind === 'dir' ? (
                <button
                  type="button"
                  className="wb-browse-row-main"
                  onClick={() => goTo([...parts, entry.name])}
                >
                  <FolderIcon />
                  <span className="wb-browse-row-name">{entry.name}</span>
                </button>
              ) : (
                <ProjectFileRow
                  name={entry.name}
                  meta={changedLabel(entry.modifiedMs)}
                  onPreview={() => onPreview(pathOf(entry.name))}
                  onAddToChat={
                    onAddToChat
                      ? () => {
                          onAddToChat(pathOf(entry.name));
                          setNotice({ text: `Added ${entry.name} to the message.`, warn: false });
                        }
                      : undefined
                  }
                  onOpen={() => openFile(entry.name, false)}
                  onReveal={() => openFile(entry.name, true)}
                />
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {entries.length > shown.length ? (
        <button type="button" className="wb-browse-more" onClick={() => setShowAll(true)}>
          {showMore(entries.length - shown.length)}
        </button>
      ) : null}
      {listing.state === 'ready' && listing.truncated && (showAll || entries.length <= FOLDER_ROWS_SHOWN) ? (
        <p className="wb-browse-note">
          Only the first {entries.length} are listed. Open the folder in {FILE_MANAGER} to see the rest.
        </p>
      ) : null}
      {listing.state === 'ready' && (listing.hidden > 0 || includeHidden) ? (
        <p className="wb-browse-note">
          {includeHidden ? HIDDEN_SHOWN : hiddenItems(listing.hidden)}
          {' · '}
          <button type="button" className="wb-link" onClick={() => setIncludeHidden(!includeHidden)}>
            {includeHidden ? HIDDEN_TOGGLE.hide : HIDDEN_TOGGLE.show}
          </button>
        </p>
      ) : null}
    </div>
  );
}
