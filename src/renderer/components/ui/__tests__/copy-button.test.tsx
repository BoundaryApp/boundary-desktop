import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { CopyButton, copyOnCmdC } from '../copy-button';

let writeText: Mock;

beforeEach(() => {
  writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Lets the copy promise chain settle. */
const settle = () => act(async () => {});

describe('CopyButton', () => {
  it('copies its text and says so', async () => {
    render(<CopyButton text="web-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy name' }));
    await settle();
    expect(writeText).toHaveBeenCalledWith('web-1');
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe('Copied');
  });

  it('keeps the click and Enter from reaching the row', async () => {
    const onRow = vi.fn();
    render(
      <div onClick={onRow} onKeyDown={onRow}>
        <CopyButton text="web-1" />
      </div>
    );
    const button = screen.getByRole('button', { name: 'Copy name' });
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(button);
    await settle();
    expect(onRow).not.toHaveBeenCalled();
  });

  it('says when the clipboard refuses', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    render(<CopyButton text="web-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy name' }));
    await settle();
    expect(screen.getByRole('button', { name: 'Couldn’t copy' })).toBeTruthy();
  });

  it('goes back to Copy name after two seconds', async () => {
    vi.useFakeTimers();
    render(<CopyButton text="web-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy name' }));
    await settle();
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByRole('button', { name: 'Copy name' })).toBeTruthy();
  });

  it('stays out of the Tab order in a list', () => {
    render(<CopyButton text="web-1" inList />);
    expect(screen.getByRole('button', { name: 'Copy name' }).getAttribute('tabindex')).toBe('-1');
  });
});

describe('copyOnCmdC', () => {
  const Row: React.FC<{ copy: (text: string) => Promise<boolean> }> = ({ copy }) => (
    <div data-testid="row" tabIndex={0} onKeyDown={(event) => copyOnCmdC(event, 'web-1', copy)}>
      <span>web-1</span>
      <button type="button">More</button>
    </div>
  );

  it('copies the name on Cmd+C or Ctrl+C from the focused row', () => {
    const copy = vi.fn(async () => true);
    render(<Row copy={copy} />);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'c', metaKey: true });
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'c', ctrlKey: true });
    expect(copy).toHaveBeenCalledTimes(2);
    expect(copy).toHaveBeenCalledWith('web-1');
  });

  it('leaves a key from a control inside the row alone', () => {
    const copy = vi.fn(async () => true);
    render(<Row copy={copy} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'More' }), { key: 'c', metaKey: true });
    expect(copy).not.toHaveBeenCalled();
  });

  it('leaves a text selection to the normal copy', () => {
    const copy = vi.fn(async () => true);
    render(<Row copy={copy} />);
    const range = document.createRange();
    range.selectNodeContents(screen.getByText('web-1'));
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'c', metaKey: true });
    window.getSelection()!.removeAllRanges();
    expect(copy).not.toHaveBeenCalled();
  });

  it('ignores other keys', () => {
    const copy = vi.fn(async () => true);
    render(<Row copy={copy} />);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'c' });
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'v', metaKey: true });
    expect(copy).not.toHaveBeenCalled();
  });
});
