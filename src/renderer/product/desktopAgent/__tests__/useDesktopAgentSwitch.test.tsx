import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { noteDesktopAgentShortcut, useDesktopAgentSwitch } from '../useDesktopAgentSwitch';

afterEach(cleanup);

function Reader({ label }: { label: string }) {
  const { on, hidden, shortcut } = useDesktopAgentSwitch();
  return <span data-testid={label}>{`${on ? 'on' : 'off'} ${hidden ? 'hidden' : 'shown'} ${shortcut ?? 'none'}`}</span>;
}

interface Handlers {
  changed?: (on: boolean) => void;
  hidden?: (hidden: boolean) => void;
}

function stubSwitch() {
  const handlers: Handlers = {};
  const get = vi.fn().mockResolvedValue({ available: true, on: true, hidden: false, shortcut: 'Control+Alt+B' });
  stubElectronAPI({
    desktopAgent: {
      get,
      onChanged: vi.fn((handler: (on: boolean) => void): (() => void) => {
        handlers.changed = handler;
        return () => undefined;
      }),
      onHiddenChanged: vi.fn((handler: (hidden: boolean) => void): (() => void) => {
        handlers.hidden = handler;
        return () => undefined;
      }),
    },
  });
  return { get, handlers };
}

describe('useDesktopAgentSwitch (ADR 0058)', () => {
  it('asks main once for every screen that reads it, and keeps them all current', async () => {
    const { get, handlers } = stubSwitch();
    render(
      <>
        <Reader label="shell" />
        <Reader label="settings" />
      </>
    );
    expect(screen.getByTestId('shell').textContent).toBe('off shown none');
    await act(async () => undefined);
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('settings').textContent).toBe('on shown Control+Alt+B');

    act(() => handlers.hidden?.(true));
    act(() => handlers.changed?.(false));
    expect(screen.getByTestId('shell').textContent).toBe('off hidden Control+Alt+B');
    expect(screen.getByTestId('settings').textContent).toBe('off hidden Control+Alt+B');

    // A screen opened later reads the value already loaded.
    render(<Reader label="later" />);
    expect(screen.getByTestId('later').textContent).toBe('off hidden Control+Alt+B');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('keeps the shortcut Settings saved, for the next time Settings opens', async () => {
    stubSwitch();
    const { unmount } = render(<Reader label="settings" />);
    await act(async () => undefined);
    act(() => noteDesktopAgentShortcut(null));
    unmount();
    render(<Reader label="settings" />);
    expect(screen.getByTestId('settings').textContent).toBe('on shown none');
  });

  // Each event carries one field, so the rest still comes from the read.
  it.each([
    ['the button turned off', (h: Handlers) => h.changed?.(false), 'off shown Control+Alt+B'],
    ['the button hidden', (h: Handlers) => h.hidden?.(true), 'on hidden Control+Alt+B'],
    ['a shortcut saved', () => noteDesktopAgentShortcut(null), 'on shown none'],
  ])('keeps %s during the first read', async (_change, happen, expected) => {
    const { get, handlers } = stubSwitch();
    let answer!: (value: unknown) => void;
    get.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    render(<Reader label="shell" />);
    act(() => happen(handlers));
    await act(async () => answer({ available: true, on: true, hidden: false, shortcut: 'Control+Alt+B' }));
    expect(screen.getByTestId('shell').textContent).toBe(expected);
  });
});
