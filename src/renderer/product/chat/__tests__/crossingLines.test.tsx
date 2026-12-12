import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';

// Crossing lines in the mounted chat (boundary zones study decisions 7 and 8): one under the last
// reply of each turn that sent something past the inside, from history and from a live turn.

let bridge: FakeBridge;
let chat: FakeHermesChat;

const Chat: React.FC = () => (
  <HostedChatRuntime sessionId="s1">
    <WorkbenchThread {...threadProps({ sessionId: 's1' })} />
  </HostedChatRuntime>
);

async function renderChat() {
  render(<Chat />);
  await ipcCalls.settle();
}

const crossingLines = () => screen.queryAllByRole('note').filter((note) => note.classList.contains('wb-crossing'));

describe('Crossing lines', () => {
  beforeEach(() => {
    ({ bridge, chat } = installChatBridge('s1'));
  });
  afterEach(async () => {
    await ipcCalls.settle();
    cleanup();
    expect(bridge.unfaked).toEqual([]);
  });

  it('draws one line under a stored turn that went outside, and none under a turn that stayed inside', async () => {
    chat.history = [
      { role: 'user', content: 'Plan a weekend in Lisbon', rowId: 1 },
      {
        role: 'assistant',
        content: 'Three neighbourhoods suit a first visit.',
        rowId: 2,
        crossings: [
          { kind: 'web-search', zone: 'outside', count: 2, hosts: [] },
          { kind: 'page-read', zone: 'outside', count: 1, hosts: ['visitlisboa.example'] },
        ],
      },
      { role: 'user', content: 'Save that to my notes', rowId: 3 },
      { role: 'assistant', content: 'Saved.', rowId: 4 },
    ];
    await renderChat();
    const lines = crossingLines();
    expect(lines.map((line) => line.textContent)).toEqual([
      'Left the boundary: 2 web searches, 1 page read (visitlisboa.example)',
    ]);
    expect(lines[0].querySelector('.wb-zone-ring.is-outside')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('draws the line when a live turn ends, from the tools it ran', async () => {
    await renderChat();
    const input = document.querySelector('textarea:not([aria-hidden])') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Find a hotel');
      fireEvent.input(input);
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send message' })));
    await ipcCalls.settle();
    await chat.tool({ toolId: 't1', name: 'mcp__searxng__searxng_web_search', status: 'running', args: { query: 'hotel Chiado' } });
    await chat.tool({ toolId: 't1', name: 'mcp__searxng__searxng_web_search', status: 'done' });
    await chat.tool({ toolId: 't2', name: 'mcp__searxng__web_url_read', status: 'done', args: { url: 'https://hotel.example/rooms?d=fri' } });
    await chat.stream('Two hotels have rooms.');
    await chat.finish();
    await ipcCalls.settle();
    expect(crossingLines().map((line) => line.textContent)).toEqual([
      'Left the boundary: 1 web search, 1 page read (hotel.example)',
    ]);
    expect(document.body.textContent).not.toContain('hotel Chiado');
  });
});
