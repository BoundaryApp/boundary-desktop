import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostBridgeApprovalEvent } from '../../../../shared/types/hostBridge';
import { HostBridgeApproval } from '../HostBridgeApproval';

function event(overrides: Partial<HostBridgeApprovalEvent> = {}): HostBridgeApprovalEvent {
  return {
    id: 'apr-1',
    capability: 'notify',
    title: 'Show a notification',
    detail: 'Build finished\nAll tests passed',
    alwaysDescription: 'Hermes can show notifications without asking.',
    choices: ['allow', 'always', 'deny'],
    expiresAt: Date.now() + 120_000,
    ...overrides,
  };
}

describe('HostBridgeApproval', () => {
  afterEach(() => cleanup());

  it("shows Boundary's reading of the call and allows it", () => {
    const onRespond = vi.fn();
    render(<HostBridgeApproval approval={event()} queueSize={1} onRespond={onRespond} />);
    expect(screen.getByText('On this computer · Show a notification')).toBeTruthy();
    expect(screen.getByText(/Build finished/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Allow/ }));
    expect(onRespond).toHaveBeenCalledWith('allow');
  });

  it('denies on Escape and allows on Enter', () => {
    const onRespond = vi.fn();
    render(<HostBridgeApproval approval={event()} queueSize={1} onRespond={onRespond} />);
    const card = screen.getByRole('alertdialog');
    fireEvent.keyDown(card, { key: 'Escape' });
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onRespond.mock.calls).toEqual([['deny'], ['allow']]);
  });

  it('asks for confirmation before "always"', () => {
    const onRespond = vi.fn();
    render(<HostBridgeApproval approval={event()} queueSize={2} onRespond={onRespond} />);
    expect(screen.getByText('1 / 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Always allow…' }));
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByText('Hermes can show notifications without asking.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(onRespond).toHaveBeenCalledWith('always');
  });

  it('offers no "Always allow" for calls that ask every time', () => {
    const onRespond = vi.fn();
    render(
      <HostBridgeApproval
        approval={event({ capability: 'clipboard_read', title: 'Read your clipboard', alwaysDescription: undefined, choices: ['allow', 'deny'] })}
        queueSize={1}
        onRespond={onRespond}
      />
    );
    expect(screen.queryByRole('button', { name: 'Always allow…' })).toBeNull();
  });

  it('ignores clicks while busy', () => {
    const onRespond = vi.fn();
    render(<HostBridgeApproval approval={event()} queueSize={1} busy onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: /Allow/ }));
    expect(onRespond).not.toHaveBeenCalled();
  });

  describe('consequence card', () => {
    const lasting = (overrides: Partial<HostBridgeApprovalEvent> = {}) =>
      event({
        capability: 'host_lasting',
        title: 'Delete 2 files on "home"',
        detail: 'rm /Volumes/home/a.docx /Volumes/home/b',
        alwaysDescription: 'Don\'t ask again for deletes on "home"',
        consequence: {
          loss: "Network shares have no Trash. These files can't be recovered after this.",
          items: [
            { label: '/Volumes/home/a.docx', size: 2_200_000 },
            { label: '/Volumes/home/b', size: null },
          ],
          more: 3,
        },
        ...overrides,
      });

    it('shows title, loss, rows with sizes and more, and not the command', () => {
      render(<HostBridgeApproval approval={lasting()} queueSize={1} onRespond={vi.fn()} />);
      expect(screen.getByText('Delete 2 files on "home"')).toBeTruthy();
      expect(screen.getByText("Network shares have no Trash. These files can't be recovered after this.")).toBeTruthy();
      expect(screen.getByText('/Volumes/home/a.docx')).toBeTruthy();
      expect(screen.getByText('2.1 MB')).toBeTruthy();
      expect(screen.getByText('and 3 more')).toBeTruthy();
      expect(screen.queryByText(/rm \/Volumes/)).toBeNull();
      expect(screen.queryByText(/Hermes is asking/)).toBeNull();
    });

    it('Do it unticked responds allow; Not now responds deny', () => {
      const onRespond = vi.fn();
      render(<HostBridgeApproval approval={lasting()} queueSize={1} onRespond={onRespond} />);
      fireEvent.click(screen.getByRole('button', { name: /Do it/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
      expect(onRespond.mock.calls).toEqual([['allow'], ['deny']]);
    });

    it("Do it with Don't ask again ticked responds always", () => {
      const onRespond = vi.fn();
      render(<HostBridgeApproval approval={lasting()} queueSize={1} onRespond={onRespond} />);
      fireEvent.click(screen.getByRole('checkbox', { name: 'Don\'t ask again for deletes on "home"' }));
      fireEvent.click(screen.getByRole('button', { name: /Do it/ }));
      expect(onRespond).toHaveBeenCalledWith('always');
    });

    it("ticking Don't ask again renames Do it to say what is saved, and unticking names it back", () => {
      render(<HostBridgeApproval approval={lasting()} queueSize={1} onRespond={vi.fn()} />);
      expect(screen.getByRole('button', { name: /^Do it/ }).textContent).toBe('Do it ↵');
      fireEvent.click(screen.getByRole('checkbox'));
      expect(screen.getByRole('button', { name: /^Do it/ }).textContent).toBe("Do it and don't ask again ↵");
      fireEvent.click(screen.getByRole('checkbox'));
      expect(screen.getByRole('button', { name: /^Do it/ }).textContent).toBe('Do it ↵');
    });

    it('a tick on one card does not carry to the next card', () => {
      const onRespond = vi.fn();
      const { rerender } = render(<HostBridgeApproval approval={lasting()} queueSize={2} onRespond={onRespond} />);
      fireEvent.click(screen.getByRole('checkbox'));
      rerender(<HostBridgeApproval approval={lasting({ id: 'apr-2' })} queueSize={1} onRespond={onRespond} />);
      expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
      expect(screen.getByRole('button', { name: /^Do it/ }).textContent).toBe('Do it ↵');
      fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Enter' });
      expect(onRespond).toHaveBeenCalledWith('allow');
    });

    it('Enter does what Do it does', () => {
      const onRespond = vi.fn();
      render(<HostBridgeApproval approval={lasting()} queueSize={1} onRespond={onRespond} />);
      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Enter' });
      expect(onRespond).toHaveBeenCalledWith('always');
    });

    it('has no checkbox without the always choice', () => {
      render(
        <HostBridgeApproval approval={lasting({ alwaysDescription: undefined, choices: ['allow', 'deny'] })} queueSize={1} onRespond={vi.fn()} />
      );
      expect(screen.queryByRole('checkbox')).toBeNull();
    });

    it('shows the command and labels the button Get the command for a hand-back card', () => {
      const onRespond = vi.fn();
      render(
        <HostBridgeApproval
          approval={lasting({
            title: 'Run a command as another user',
            alwaysDescription: undefined,
            choices: ['allow', 'deny'],
            consequence: { loss: 'x', items: [], more: 0, command: 'sudo rm x', handBack: true },
          })}
          queueSize={1}
          onRespond={onRespond}
        />
      );
      expect(screen.getByText('sudo rm x')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Do it/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Get the command/ }));
      expect(onRespond).toHaveBeenCalledWith('allow');
    });
  });
});
