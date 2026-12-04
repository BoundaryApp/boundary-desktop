import React from 'react';
import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetPanelChatForTests, setPanelChat } from '../../agentPanel/agentPanelChat';
import { AgentWindow } from '../AgentWindow';
import { SHEET_QUERY, type AgentButtonSpot } from '../agentButtonSpot';

const h = vi.hoisted(() => ({ requestChatOpen: vi.fn() }));
vi.mock('../../chat/chatOpenRequests', () => ({ requestChatOpen: h.requestChatOpen }));

// The chat view is AgentChatPanel.test's; here it is a composer and the prompt that offers ⤢.
vi.mock('../../agentPanel/AgentChatPanel', () => ({
  AgentChatPanel: ({ onExpand, expandLabel }: { onExpand: (chatId: string | null) => void; expandLabel?: string }) => (
    <div>
      <textarea aria-label="Message" />
      <button type="button" onClick={() => onExpand('c-wide')}>
        {expandLabel}
      </button>
    </div>
  ),
}));

function mount(spot: AgentButtonSpot = { edge: 'bottom', along: 1 }) {
  const onClose = vi.fn();
  render(
    <div>
      <button type="button">Behind</button>
      <AgentWindow name="Marlow" spot={spot} onClose={onClose} />
    </div>
  );
  return { onClose, window: screen.getByRole('dialog', { name: 'Marlow, only you see this' }) };
}

describe('the agent window', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetPanelChatForTests();
    h.requestChatOpen.mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('sits beside the button with the agent’s name, and puts focus in the composer', () => {
    const { window: box } = mount();
    expect(box.style.bottom).toBe('calc(16px + 68px)');
    expect(box.textContent).toContain('Marlow');
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' }));
  });

  it('closes on × and on Escape from inside it, but not on Escape elsewhere', () => {
    const { onClose } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);

    const behind = screen.getByRole('button', { name: 'Behind' });
    behind.focus();
    fireEvent.keyDown(behind, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('leaves Escape to a menu open from it, and to one that already took it', () => {
    const { onClose } = mount();
    const composer = screen.getByRole('textbox', { name: 'Message' });
    // Menus are portalled out of the window, so it looks for one anywhere in the document.
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
    fireEvent.keyDown(composer, { key: 'Escape' });
    menu.remove();
    expect(onClose).not.toHaveBeenCalled();

    composer.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
    fireEvent.keyDown(composer, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('opens the chat it shows in Chat with ⤢ and closes, as the chat view’s own prompt does, whose link names Chat', () => {
    const { onClose } = mount();
    act(() => setPanelChat('c-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Open in Chat' }));
    expect(h.requestChatOpen).toHaveBeenLastCalledWith('c-1');
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Answer in Chat' }));
    expect(h.requestChatOpen).toHaveBeenLastCalledWith('c-wide');
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('refuses drops from the screen behind it', () => {
    mount();
    const composer = screen.getByRole('textbox', { name: 'Message' });
    const reached = vi.fn();
    composer.addEventListener('drop', reached);
    const drop = createEvent.drop(composer, { dataTransfer: { dropEffect: 'copy', types: ['text/plain'] } });
    fireEvent(composer, drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(reached).not.toHaveBeenCalled();
  });

  it('opens as a sheet on the button’s side below 720 pixels wide, and back beside it when wider', () => {
    // A stand-in for the window width query: narrow until the test widens it.
    const query = { matches: true, listeners: new Set<() => void>() };
    vi.stubGlobal('matchMedia', (media: string) => {
      expect(media).toBe(SHEET_QUERY);
      return {
        get matches() {
          return query.matches;
        },
        addEventListener: (_: string, fn: () => void) => query.listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => query.listeners.delete(fn),
      };
    });
    const { window: box } = mount({ edge: 'bottom', along: 1 });
    expect(box.className).toBe('wb-agent-window is-sheet is-right');
    expect(box.style.right).toBe('0px');
    expect(box.style.bottom).toBe('');
    expect(box.style.transform).toBe('');

    act(() => {
      query.matches = false;
      for (const fn of query.listeners) fn();
    });
    expect(box.className).toBe('wb-agent-window');
    expect(box.style.bottom).toBe('calc(16px + 68px)');
  });

  it('opens a sheet from the left for a button at the left end of an edge', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: (): void => undefined, removeEventListener: (): void => undefined }));
    const { window: box } = mount({ edge: 'top', along: 0 });
    expect(box.className).toBe('wb-agent-window is-sheet is-left');
    expect(box.style.left).toBe('0px');
  });
});
