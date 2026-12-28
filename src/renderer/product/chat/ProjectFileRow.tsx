import React from 'react';
import { Button } from '@boundaryapp/ui/button';
import { ADD_TO_CHAT, SHOW_IN_FILE_MANAGER, addFileToChat, openFileNamed, previewFile, showFileInManager } from './chatLabels';

const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const yearFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

/** When a file last changed: a time today, a day this year, a full date before that. */
export function changedLabel(ms: number | null, now: Date = new Date()): string {
  if (ms === null) return '';
  const when = new Date(ms);
  if (when.toDateString() === now.toDateString()) return timeFormat.format(when);
  return when.getFullYear() === now.getFullYear() ? dayFormat.format(when) : yearFormat.format(when);
}

export function FolderIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M2 4.5c0-.6.4-1 1-1h3.2l1.3 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" />
    </svg>
  );
}

function AddIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

function OpenIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M9 3h4v4M13 3L7.5 8.5" />
      <path d="M11.5 9.5V13H3V4.5h3.5" />
    </svg>
  );
}

function RevealIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <circle cx="7" cy="7" r="3.8" />
      <path d="M10 10l3.5 3.5" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3" />
    </svg>
  );
}

export interface ProjectFileRowProps {
  name: string;
  /** The folder it is in, shown small after the name (Recent and search). */
  where?: string;
  /** Shown at the right until the row is hovered or focused: when it changed, or a tag. */
  meta?: React.ReactNode;
  /** The name opens the file in the panel's preview (ADR 0078 §6). */
  onPreview: () => void;
  /** Absent hides **Add to chat**. */
  onAddToChat?: () => void;
  onOpen: () => void;
  onReveal: () => void;
}

/** A file in the Project tab: its name opens the preview, with Add, Open and Show in Finder on hover. */
export function ProjectFileRow({ name, where, meta, onPreview, onAddToChat, onOpen, onReveal }: ProjectFileRowProps) {
  return (
    <>
      <button type="button" className="wb-browse-row-main" title={previewFile(name)} onClick={onPreview}>
        <FileIcon />
        <span className="wb-browse-row-name">
          {name}
          {where ? <small className="wb-browse-row-where">{where}</small> : null}
        </span>
      </button>
      <span className="wb-browse-row-when">{meta}</span>
      <span className="wb-browse-row-acts">
        {onAddToChat ? (
          <Button
            type="button"
            variant="quiet"
            size="icon-xs"
            aria-label={addFileToChat(name)}
            title={ADD_TO_CHAT}
            onClick={onAddToChat}
          >
            <AddIcon />
          </Button>
        ) : null}
        <Button
          type="button"
          variant="quiet"
          size="icon-xs"
          aria-label={openFileNamed(name)}
          title="Open in its app"
          onClick={onOpen}
        >
          <OpenIcon />
        </Button>
        <Button
          type="button"
          variant="quiet"
          size="icon-xs"
          aria-label={showFileInManager(name)}
          title={SHOW_IN_FILE_MANAGER}
          onClick={onReveal}
        >
          <RevealIcon />
        </Button>
      </span>
    </>
  );
}
