import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import { select } from './selectText';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';
import type { WritingCheckRequest } from '../WritingCheckPane';

// Replies render through the real streamdown here: its elements are what a selection crosses.

let bridge: FakeBridge;
let chat: FakeHermesChat;

const PROMPT = '> Quoted line.\n\nFirst ask.\nSecond line.\n\nLast ask.';
const REPLY = [
  '# Harbour plan',
  'One ends **here**.',
  'Two has **bold**ly set words and a [link](https://example.com) inside.  \nAfter a hard break.',
  '- item one\n- item two\n  - nested item',
  '| Gate | State |\n|---|---|\n| east | stuck |\n| west | open |',
  '```ts\nconst a = 1;\n  const b = 2;\n```',
  'Final words.',
].join('\n\n');

/** Selects from `from` to the end of `to`, presses Check and gives back the text to be checked. */
async function checkedText(from: string, to: string): Promise<string> {
  const onCheckReply = vi.fn<(request: Omit<WritingCheckRequest, 'seq'>) => void>();
  render(
    <HostedChatRuntime sessionId="s1">
      <WorkbenchThread {...threadProps({ sessionId: 's1', onCheckReply })} />
    </HostedChatRuntime>
  );
  await ipcCalls.settle();
  // Code blocks load apart from the rest of a reply.
  await waitFor(() => expect(document.querySelector('.wb-prose pre code')?.textContent).toContain('const b'));
  await select(from, to);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check' })));
  return onCheckReply.mock.calls[0][0].markdown;
}

describe('Check writing on a selection of several blocks', () => {
  beforeEach(() => {
    ({ bridge, chat } = installChatBridge('s1'));
    chat.history = [
      { role: 'user', content: PROMPT, rowId: 1 },
      { role: 'assistant', content: REPLY, rowId: 2 },
    ];
    Range.prototype.getBoundingClientRect = () => new DOMRect(10, 20, 30, 10);
  });
  afterEach(async () => {
    window.getSelection()?.removeAllRanges();
    await ipcCalls.settle();
    cleanup();
    expect(bridge.unfaked).toEqual([]);
  });

  it('keeps paragraphs apart, and only their selected parts', async () => {
    expect(await checkedText('ends', 'Two has')).toBe('ends here.\n\nTwo has');
  });

  it('adds nothing around bold text and links, and one line break for a hard break', async () => {
    expect(await checkedText('Two has', 'hard break.')).toBe(
      'Two has boldly set words and a link inside.\nAfter a hard break.'
    );
  });

  it('keeps headings and list items apart, nested ones too', async () => {
    expect(await checkedText('plan', 'One')).toBe('plan\n\nOne');
    cleanup();
    expect(await checkedText('item one', 'nested')).toBe('item one\n\nitem two\n\nnested');
  });

  it('keeps table rows and cells apart', async () => {
    expect(await checkedText('Gate', 'west')).toBe('Gate\tState\n\neast\tstuck\n\nwest');
  });

  it('keeps a code block apart from the text after it, and its lines from each other', async () => {
    expect(await checkedText('const a', 'Final')).toBe('const a = 1;\n  const b = 2;\n\nFinal');
  });

  it('keeps a prompt’s quote and typed lines, and the messages, apart', async () => {
    expect(await checkedText('line.', 'One ends')).toBe(
      'line.\n\nFirst ask.\nSecond line.\n\nLast ask.\n\nHarbour plan\n\nOne ends'
    );
  });
});
