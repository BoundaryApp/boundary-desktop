import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { RightInspector } from '../RightInspector';
import type { WritingCheckRequest } from '../WritingCheckPane';

stubElectronAPI({ agents: { getSoul: vi.fn(async () => ({ success: false })), revealSoul: vi.fn() } });


const FLAGGED = [
  'Great question! Remote work has become a pivotal part of the business landscape.',
  '',
  "It's not just about working from home, it's about how we collaborate. I hope this helps!",
].join('\n');

const PLAIN = [
  'The build passed on Tuesday after we pinned the compiler to the version the release used.',
  'Two tests still fail on the older Mac, both in the date parser, and Dan thinks the time zone',
  'database on that machine is out of date. I will update it tomorrow and run them again.',
  'If they pass, we can tag the release on Thursday morning and send notes to the three teams',
  'waiting on it.',
].join(' ');

const builtin = {
  slug: 'assistant',
  builtIn: true,
  displayName: 'Marlow',
  handle: 'marlow',
  role: 'Assistant',
  createdAt: '2026-01-01T00:00:00.000Z',
};

function inspector(check: WritingCheckRequest | null, handlers: Partial<Record<'onBack' | 'onShowCheckedReply', () => void>> = {}) {
  return (
    <RightInspector
      whosHere={<p>Who is here</p>}
      details={check ? { kind: 'check', check } : null}
      onBack={handlers.onBack ?? (() => undefined)}
      agents={[builtin]}
      onAddToChannel={() => undefined}
      onShowCheckedReply={handlers.onShowCheckedReply ?? (() => undefined)}
    />
  );
}

const request = (markdown: string, seq = 1): WritingCheckRequest => ({
  seq,
  messageId: 'm1',
  markdown,
  source: 'Reply · Today 11:42',
});

const marks = () => document.querySelectorAll('.wb-check-prose mark');

describe('Writing check as details', () => {
  afterEach(cleanup);

  it("shows a check in place of Who's here", () => {
    const { rerender } = render(inspector(null));
    expect(screen.getByText('Who is here')).toBeTruthy();
    rerender(inspector(request(FLAGGED)));
    expect(screen.queryByText('Who is here')).toBeNull();
    expect(screen.getByText('Writing check')).toBeTruthy();
    expect(screen.getByText('Reply · Today 11:42')).toBeTruthy();
  });

  it('counts the flags, highlights them and explains the one in focus', async () => {
    render(inspector(request(FLAGGED)));
    const result = screen.getByTestId('check-count');
    expect(result.textContent).toMatch(/^\d+ flags$/);
    expect(screen.getByText(/Too short for a rate · \d+ words/)).toBeTruthy();
    expect(marks().length).toBeGreaterThan(3);

    const pivotal = [...marks()].find((m) => m.textContent === 'pivotal') as HTMLElement;
    await act(async () => fireEvent.focus(pivotal));
    const detail = screen.getByTestId('check-detail');
    expect(detail.textContent).toContain('Model vocabulary');
    expect(detail.textContent).toContain('pattern 7');
  });

  it('hides a category’s highlights when its filter is turned off', async () => {
    render(inspector(request(FLAGGED)));
    const filters = within(screen.getByRole('group', { name: 'Show categories' }));
    const framing = filters.getByRole('button', { name: /^Framing \d+$/ });
    const before = marks().length;
    await act(async () => fireEvent.click(framing));
    expect(framing.getAttribute('aria-pressed')).toBe('false');
    expect(marks().length).toBeLessThan(before);
    expect([...marks()].some((m) => m.textContent?.includes('I hope this helps'))).toBe(false);
  });

  it('says so when a reply has no flags, with a rate once it is long enough', () => {
    render(inspector(request(PLAIN)));
    expect(screen.getByTestId('check-count').textContent).toBe('No flags');
    expect(screen.getByText(/^0 per 100 words · \d+ words$/)).toBeTruthy();
    expect(marks().length).toBe(0);
  });

  it("shows the reply in the chat, and goes back with ‹ Who's here", async () => {
    const onBack = vi.fn();
    const onShowCheckedReply = vi.fn();
    render(inspector(request(FLAGGED), { onBack, onShowCheckedReply }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Show in chat' })));
    expect(onShowCheckedReply).toHaveBeenCalledWith('m1');
    expect(screen.queryByRole('button', { name: 'Close check' })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: "‹ Who's here" })));
    expect(onBack).toHaveBeenCalled();
  });
});
