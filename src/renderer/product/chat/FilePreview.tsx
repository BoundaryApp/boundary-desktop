import React, { useEffect, useRef, useState } from 'react';
import { Streamdown } from 'streamdown';
import type { HermesProjectFileReadResult } from '../../../shared/types/hermesProjectTypes';
import { Button } from '@boundaryapp/ui/button';
import { useOwnerDocument, useOwnerWindow } from '@boundaryapp/ui/ownerDocument';
import { formatBytes } from '../../../shared/utils/format';
import { ADD_TO_CHAT, OPEN_FILE, SHOW_IN_FILE_MANAGER } from './chatLabels';

/** A file in one of the project's folders, as the preview opens it. */
export interface PreviewTarget {
  projectId: string;
  sourceId: string;
  relPath: string;
  /** The folder's name, shown before the path. */
  sourceLabel: string;
  /** Opened from the reply's Files line, so this chat wrote the file. */
  changed: boolean;
}

export interface FilePreviewProps {
  target: PreviewTarget;
  /** Escape: back to Who's here, as the panel's **‹ Who's here** does. */
  onBack: () => void;
  /** Puts the file in the composer; absent hides **Add to chat**. */
  onAddToChat?: (relPath: string) => void;
}

/** Popups that own Escape; while one is open, Escape is theirs. */
const ESCAPE_OWNERS = '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]';

type Loaded = { state: 'loading' } | { state: 'error'; error: string } | ({ state: 'ready' } & HermesProjectFileReadResult);

/** A project file as the right panel's details (ADR 0078 §6, quiet start decision 11). */
export function FilePreview({ target, onBack, onAddToChat }: FilePreviewProps) {
  const { projectId, sourceId, relPath, sourceLabel, changed } = target;
  const name = relPath.split('/').pop() ?? relPath;
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const ownerDocument = useOwnerDocument();
  const ownerWindow = useOwnerWindow();
  const overlayRoot = ownerDocument.body;

  useEffect(() => {
    let current = true;
    setLoaded({ state: 'loading' });
    setNotice(null);
    void window.electronAPI.projects.readFile({ projectId, sourceId, relPath }).then((result) => {
      if (!current) return;
      setLoaded(
        result.success
          ? { state: 'ready', ...result }
          : { state: 'error', error: result.error ?? `${name} could not be read.` }
      );
    });
    return () => {
      current = false;
    };
  }, [projectId, sourceId, relPath, name]);

  // Focus moves into the panel so Escape goes back from there.
  useEffect(() => {
    sectionRef.current?.focus();
  }, [projectId, sourceId, relPath]);

  // Escape returns to Who's here. Capture runs before the overlay inspector's own Escape, which
  // skips an event that is already handled. Only when focus is in the inspector or nowhere, so
  // Escape in the composer keeps its meaning there.
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (ownerDocument.querySelector(ESCAPE_OWNERS)) return;
      const focused = ownerDocument.activeElement;
      const inInspector = Boolean(focused?.closest('.wb-right'));
      if (!inInspector && focused !== ownerDocument.body && focused !== null) return;
      event.preventDefault();
      onBackRef.current();
    };
    ownerWindow.addEventListener('keydown', onKeyDown, true);
    return () => ownerWindow.removeEventListener('keydown', onKeyDown, true);
  }, [ownerDocument, ownerWindow]);

  const openFile = (reveal: boolean) => {
    setNotice(null);
    void window.electronAPI.projects.openFile({ projectId, sourceId, relPath, reveal }).then((result) => {
      if (!result.success) setNotice({ text: result.error ?? `${name} could not be opened.`, warn: true });
    });
  };

  const preview = loaded.state === 'ready' ? loaded.preview : null;

  return (
    <section ref={sectionRef} tabIndex={-1} className="wb-preview" aria-label={`Preview ${name}`}>
      <header className="wb-preview-head">
        <span className="wb-preview-title">
          <b title={name}>{name}</b>
          <span className="mono" title={`${sourceLabel}/${relPath}`}>
            {sourceLabel}/{relPath}
          </span>
        </span>
      </header>

      {changed ? <p className="wb-preview-changed">Changed in this chat</p> : null}

      <div className="wb-preview-body">
        {loaded.state === 'loading' ? <p className="wb-browse-note">Loading…</p> : null}
        {loaded.state === 'error' ? <p className="wb-warn">{loaded.error}</p> : null}
        {preview?.kind === 'markdown' ? (
          <Streamdown className="wb-streamdown" portal={overlayRoot} skipHtml>
            {preview.text}
          </Streamdown>
        ) : null}
        {preview?.kind === 'text' ? <pre className="wb-preview-text">{preview.text}</pre> : null}
        {preview?.kind === 'image' ? <img className="wb-preview-image" src={preview.dataUrl} alt={name} /> : null}
        {loaded.state === 'ready' && !preview ? (
          <dl className="wb-preview-facts">
            <dt>Name</dt>
            <dd>{loaded.name ?? name}</dd>
            <dt>Size</dt>
            <dd>{formatBytes(loaded.size ?? 0)}</dd>
            <dt>Kind</dt>
            <dd>{loaded.kindLabel ?? 'File'}</dd>
          </dl>
        ) : null}
        {loaded.state === 'ready' && loaded.note ? <p className="wb-browse-note">{loaded.note}</p> : null}
      </div>

      {notice ? (
        <p className={notice.warn ? 'wb-warn' : 'wb-browse-note'} role="status">
          {notice.text}
        </p>
      ) : null}
      <div className="wb-preview-actions">
        {onAddToChat ? (
          <Button
            type="button"
            size="sm"
            onClick={() => {
              onAddToChat(relPath);
              setNotice({ text: `Added ${name} to the message.`, warn: false });
            }}
          >
            {ADD_TO_CHAT}
          </Button>
        ) : null}
        <Button type="button" variant="secondary" size="sm" onClick={() => openFile(false)}>
          {OPEN_FILE}
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={() => openFile(true)}>
          {SHOW_IN_FILE_MANAGER}
        </Button>
      </div>
    </section>
  );
}
