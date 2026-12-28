import React, { useEffect, useState } from 'react';
import { ariaShortcut, formatShortcut } from '../../../shared/appCommands';
import { isMacPlatform, useAppCommand } from '../useAppShortcuts';
import { Button } from '@boundaryapp/ui/button';
import { layerTakesEscape } from '@boundaryapp/ui/use-dismiss';
import { settleLeftPanel, useLeftPanelPinned } from './leftPanelPref';
import { SearchButtonIcon } from './SearchPalette';
import { HIDE_SIDEBAR, KEEP_SIDEBAR_OPEN } from './chatLabels';

/** How a hidden panel was shown: a hover hides again when the pointer leaves. */
type Peek = 'hover' | 'asked' | null;

const SidebarIcon: React.FC = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
    <path d="M6 2.5v11" />
  </svg>
);

const PinIcon: React.FC = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <path d="M5.5 2h5l-.8 4 2.4 2.4H3.9L6.3 6zM8 8.4V14" strokeLinejoin="round" />
  </svg>
);

/**
 * The chat screen's left panel (ADR 0084 §1, quiet start spec decision 1). Pinned, it sits beside
 * the chat. Hidden, a sidebar button at the top left of the chat, a hover at the chat's left edge
 * or ⌘\ show it over the chat, and its pin keeps it there.
 *
 * `renderRail` draws the panel's contents with `head`, the row that holds `scope` (the scope
 * header, ADR 0084 §2), the search button when `onSearch` is given (§8) and the pin or hide
 * button. `closeKey` changes when the chat area opens something else or the scope changes,
 * which hides a panel shown over it.
 *
 * `children` is the chat area. A hidden panel draws its sidebar button, edge, scrim and peek after
 * it in the document: Electron builds the window's drag area from -webkit-app-region rects in
 * document order, so a no-drag element placed before the chat's header would be covered again by
 * the header's drag rect, and a click on it would move the window instead.
 *
 * `warning` is the project's worst folder warning: while the panel is hidden, the sidebar button
 * carries an amber dot and names it (ADR 0084 §9). Each new `showRequest` shows a hidden panel,
 * as ⌘P does to focus its file search.
 */
export const LeftPanel: React.FC<{
  children: React.ReactNode;
  renderRail: (head: React.ReactNode) => React.ReactNode;
  closeKey: string;
  scope?: React.ReactNode;
  /** Opens the search palette; a panel shown over the chat goes away first. */
  onSearch?: () => void;
  warning?: string | null;
  showRequest?: number | null;
}> = ({ children, renderRail, closeKey, scope, onSearch, warning = null, showRequest = null }) => {
  const [pinned, setPinned] = useLeftPanelPinned();
  const [peek, setPeek] = useState<Peek>(null);
  const isMac = isMacPlatform();
  const shortcut = formatShortcut('toggle-sidebar', isMac);
  const keys = ariaShortcut('toggle-sidebar', isMac);
  const searchShortcut = formatShortcut('search', isMac);

  useEffect(settleLeftPanel, []);

  // Opening a conversation or page from the panel puts it away again.
  const [shownFor, setShownFor] = useState(closeKey);
  if (shownFor !== closeKey) {
    setShownFor(closeKey);
    if (peek) setPeek(null);
  }

  const [seenShow, setSeenShow] = useState(showRequest);
  if (showRequest !== seenShow) {
    setSeenShow(showRequest);
    if (showRequest !== null && !pinned && peek !== 'asked') setPeek('asked');
  }

  useAppCommand((command) => {
    if (command !== 'toggle-sidebar') return;
    if (pinned) setPinned(false);
    else setPeek((current) => (current ? null : 'asked'));
  });

  useEffect(() => {
    if (!peek) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !layerTakesEscape()) setPeek(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [peek]);

  const head = (
    <div className="wb-left-head">
      {scope}
      <span className="wb-grow" aria-hidden="true" />
      {onSearch ? (
        <Button
          variant="quiet"
          size="icon-sm"
          type="button"
          className="wb-left-toggle"
          aria-label="Search and go to"
          aria-keyshortcuts={ariaShortcut('search', isMac)}
          title={`Search and go to  ${searchShortcut}`}
          onClick={() => {
            setPeek(null);
            onSearch();
          }}
        >
          <SearchButtonIcon />
        </Button>
      ) : null}
      {pinned ? (
        <Button
          variant="quiet"
          size="icon-sm"
          type="button"
          className="wb-left-toggle"
          aria-label={HIDE_SIDEBAR}
          aria-keyshortcuts={keys}
          title={`${HIDE_SIDEBAR}  ${shortcut}`}
          onClick={() => setPinned(false)}
        >
          <SidebarIcon />
        </Button>
      ) : (
        <Button
          variant="quiet"
          size="icon-sm"
          type="button"
          className="wb-left-toggle"
          aria-label={KEEP_SIDEBAR_OPEN}
          title={KEEP_SIDEBAR_OPEN}
          onClick={() => {
            setPeek(null);
            setPinned(true);
          }}
        >
          <PinIcon />
        </Button>
      )}
    </div>
  );

  if (pinned) {
    return (
      <>
        {renderRail(head)}
        {children}
      </>
    );
  }

  const showLabel = warning ? `Show sidebar: ${warning}` : 'Show sidebar';
  return (
    <>
      {children}
      <Button
        variant="quiet"
        size="icon-sm"
        type="button"
        className="wb-left-show"
        aria-label={showLabel}
        aria-keyshortcuts={keys}
        title={`${showLabel}  ${shortcut}`}
        onClick={() => setPeek('asked')}
      >
        <SidebarIcon />
        {warning ? <span className="wb-insp-toggle-dot" data-testid="left-warning-dot" aria-hidden="true" /> : null}
      </Button>
      {peek ? null : (
        <div className="wb-left-edge" data-testid="left-edge" onMouseEnter={() => setPeek('hover')} />
      )}
      {peek === 'asked' ? (
        <div className="wb-left-scrim" aria-hidden="true" onClick={() => setPeek(null)} />
      ) : null}
      {peek ? (
        <div
          className="wb-left-peek"
          data-testid="left-peek"
          onMouseLeave={peek === 'hover' ? () => setPeek(null) : undefined}
        >
          {renderRail(head)}
        </div>
      ) : null}
    </>
  );
};
