import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchAppCommand } from '../../useAppShortcuts';
import {
  LEFT_PANEL_STORAGE_KEY,
  markLeftPanelNewInstall,
  resetLeftPanelPrefForTests,
} from '../leftPanelPref';
import { pressEscapeUnderLayer } from '../../../__tests__/escapeUnderLayer';
import { renderScreen, setUpScreen, tearDownScreen } from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));

const rail = () => document.querySelector('aside.wb-left');
const peek = () => screen.queryByTestId('left-peek');
const stored = () => window.localStorage.getItem(LEFT_PANEL_STORAGE_KEY);

/** A new install: setup has marked the panel before the chat screen first opens. */
function startNewInstall() {
  window.localStorage.removeItem(LEFT_PANEL_STORAGE_KEY);
  resetLeftPanelPrefForTests();
  markLeftPanelNewInstall();
  resetLeftPanelPrefForTests();
}

/** Closes the window and opens it again: storage stays, the in-memory choice is read afresh. */
async function restart() {
  cleanup();
  resetLeftPanelPrefForTests();
  await renderScreen();
}

describe('The left panel tucks, peeks and pins (ADR 0084 §1)', () => {
  beforeEach(setUpScreen);
  afterEach(tearDownScreen);

  it('opens a new install as one column: no rail, no inspector, a sidebar button', async () => {
    startNewInstall();
    window.localStorage.removeItem('boundary:inspector-open');
    await renderScreen();

    expect(rail()).toBeNull();
    expect(peek()).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Details' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Show sidebar' })).toBeTruthy();
    expect(stored()).toBe('hidden');
  });

  it('opens an existing install with the rail pinned, and stores that', async () => {
    await renderScreen();

    expect(rail()).toBeTruthy();
    expect(peek()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show sidebar' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Hide sidebar' })).toBeTruthy();
    expect(stored()).toBe('pinned');

    // Setup running again later doesn't hide a panel the user already has.
    markLeftPanelNewInstall();
    expect(stored()).toBe('pinned');
  });

  it('peeks from the sidebar button and hides again on Escape or a click on the chat', async () => {
    startNewInstall();
    await renderScreen();

    fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
    expect(within(peek()!).getByRole('button', { name: 'Keep sidebar open' })).toBeTruthy();
    expect(peek()!.contains(rail())).toBe(true);

    pressEscapeUnderLayer();
    expect(peek()).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(peek()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
    fireEvent.click(document.querySelector('.wb-left-scrim')!);
    expect(peek()).toBeNull();
    expect(stored()).toBe('hidden');
  });

  it('peeks on a hover at the left edge and hides when the pointer leaves the panel', async () => {
    startNewInstall();
    await renderScreen();

    fireEvent.mouseEnter(screen.getByTestId('left-edge'));
    expect(peek()).toBeTruthy();
    // A hover peek leaves the chat clickable.
    expect(document.querySelector('.wb-left-scrim')).toBeNull();

    fireEvent.mouseLeave(peek()!);
    expect(peek()).toBeNull();
    expect(rail()).toBeNull();
  });

  it('peeks with ⌘\\ and hides with it again', async () => {
    startNewInstall();
    await renderScreen();

    act(() => dispatchAppCommand('toggle-sidebar'));
    expect(peek()).toBeTruthy();
    act(() => dispatchAppCommand('toggle-sidebar'));
    expect(peek()).toBeNull();
  });

  it('puts the peek away when a chat is opened from it', async () => {
    startNewInstall();
    await renderScreen();

    fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
    fireEvent.click(within(peek()!).getByText('Resume summary'));

    await waitFor(() => expect(screen.getByText(/thread:Resume summary/)).toBeTruthy());
    expect(peek()).toBeNull();
  });

  it('pins beside the chat and stays pinned after a restart', async () => {
    startNewInstall();
    await renderScreen();

    fireEvent.mouseEnter(screen.getByTestId('left-edge'));
    fireEvent.click(within(peek()!).getByRole('button', { name: 'Keep sidebar open' }));

    expect(peek()).toBeNull();
    expect(rail()).toBeTruthy();
    expect(stored()).toBe('pinned');

    await restart();
    expect(rail()).toBeTruthy();
    expect(peek()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show sidebar' })).toBeNull();
  });

  it('unpinning hides the panel, and it stays hidden after a restart', async () => {
    await renderScreen();

    fireEvent.click(screen.getByRole('button', { name: 'Hide sidebar' }));
    expect(rail()).toBeNull();
    expect(stored()).toBe('hidden');

    await restart();
    expect(rail()).toBeNull();
    expect(screen.getByRole('button', { name: 'Show sidebar' })).toBeTruthy();
  });

  it('⌘\\ hides a pinned panel', async () => {
    await renderScreen();

    act(() => dispatchAppCommand('toggle-sidebar'));
    expect(rail()).toBeNull();
    expect(stored()).toBe('hidden');
  });
  // Electron builds the window's drag area from -webkit-app-region rects in document order, so a
  // no-drag element that comes before the chat's header is covered again by the header's drag
  // rect and its clicks move the window. Everything the hidden panel draws over the chat follows it.
  it('puts the sidebar button, edge, scrim and peek after the chat in the document', async () => {
    startNewInstall();
    await renderScreen();
    const center = document.querySelector('main.wb-center')!;
    const follows = (el: Element | null) =>
      Boolean(el && center.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);

    expect(follows(screen.getByRole('button', { name: 'Show sidebar' }))).toBe(true);
    expect(follows(screen.getByTestId('left-edge'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
    expect(follows(document.querySelector('.wb-left-scrim'))).toBe(true);
    expect(follows(peek())).toBe(true);
  });
});
