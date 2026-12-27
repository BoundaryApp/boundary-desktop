import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { FakeBridge } from '../../../__tests__/fakeBridge';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';

// The chat composer's @ menu: agents, then the project's files, asked for 150ms after typing stops.
// The fake replies are shaped like Hermes's `complete.path` for an `@` word (Hermes v1.0.0,
// `tui_gateway/methods_complete.py`): `_fuzzy_basename_items` gives `@file:<rel>` with the base
// name as display and the folder as meta, `_profile_mention_items` gives `@<profile>`, and
// `_at_root_items` gives the reference kinds for a bare `@`.

const acme = { text: '@file:letters/acme.md', display: 'acme.md', meta: 'letters' };

const project = {
  id: 'p1',
  name: 'Job Search',
  hostPath: '/Users/ada/Job Search',
  containerPath: '/opt/projects/job-search',
} as HermesProjectRecord;

const agents = [
  { slug: 'research', displayName: 'Research Assistant', handle: 'research', role: 'Finds sources' },
] as AgentProfile[];

let bridge: FakeBridge;
let completePath: Mock;

beforeEach(() => {
  completePath = vi.fn().mockResolvedValue({
    success: true,
    items: [acme],
  });
  ({ bridge } = installChatBridge('s1', { projects: { completePath: ipcCalls.track(completePath) } }));
});

afterEach(async () => {
  vi.useRealTimers();
  await ipcCalls.settle();
  cleanup();
  expect(bridge.unfaked).toEqual([]);
});

const input = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const menu = () => screen.queryByRole('listbox', { name: 'Mention' });

async function renderThread() {
  render(
    <HostedChatRuntime sessionId="s1">
      <WorkbenchThread
        {...threadProps({ sessionId: 's1', activeProject: project, projects: [project], activeProjectId: 'p1', agents })}
      />
    </HostedChatRuntime>
  );
  await ipcCalls.settle();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

async function type(value: string) {
  await act(async () => fireEvent.change(input(), { target: { value } }));
}

async function afterPause() {
  await act(async () => vi.advanceTimersByTime(150));
  await ipcCalls.settle();
}

describe('The @ menu in the chat composer', () => {
  it('asks Hermes for references matching the word, @ included', async () => {
    await renderThread();
    await type('Compare @acm');
    await afterPause();
    expect(completePath).toHaveBeenCalledWith(
      expect.objectContaining({ word: '@acm', cwd: '/opt/projects/job-search' })
    );
    expect(screen.getByRole('option', { name: /acme\.md/ })).toBeTruthy();
  });

  it('inserts the picked file as Hermes sent it, without a second @', async () => {
    await renderThread();
    await type('Compare @acm');
    await afterPause();
    await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
    expect(input().value).toBe('Compare @file:letters/acme.md ');
    expect(menu()).toBeNull();
    expect(screen.getByRole('list', { name: 'Files in this message' }).textContent).toContain('acme.md');
  });

  it('quotes a picked path with a space in it, so Hermes reads it whole', async () => {
    completePath.mockResolvedValue({
      success: true,
      items: [{ text: '@file:letters/acme cover.md', display: 'acme cover.md', meta: 'letters' }],
    });
    await renderThread();
    await type('Compare @acm');
    await afterPause();
    await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
    expect(input().value).toBe('Compare @file:`letters/acme cover.md` ');
    expect(screen.getByRole('list', { name: 'Files in this message' }).textContent).toContain('acme cover.md');
  });

  it('inserts a picked folder as a finished reference', async () => {
    completePath.mockResolvedValue({
      success: true,
      items: [{ text: '@folder:letters/', display: 'letters/', meta: 'dir' }],
    });
    await renderThread();
    await type('Read @let');
    await afterPause();
    await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
    expect(input().value).toBe('Read @folder:letters/ ');
  });

  it("leaves out Hermes's agent-profile mentions, since the menu lists the agents itself", async () => {
    completePath.mockResolvedValue({
      success: true,
      items: [{ text: '@research', display: '@research', meta: 'Finds sources' }, acme],
    });
    await renderThread();
    await type('Ask @res');
    await afterPause();
    const names = screen.getAllByRole('option').map((o) => o.textContent ?? '');
    expect(names.filter((n) => n.includes('@research'))).toEqual([]);
    expect(names.filter((n) => n.includes('Research Assistant'))).toHaveLength(1);
    expect(names.some((n) => n.includes('acme.md'))).toBe(true);
  });

  it('lists the reference kinds for a bare @, and leaves an unfinished one open', async () => {
    completePath.mockResolvedValue({
      success: true,
      items: [
        { text: '@diff', display: '@diff', meta: 'git diff' },
        { text: '@url:', display: '@url:', meta: 'fetch url' },
        { text: '@hermes', display: '@hermes', meta: 'agent profile (primary)' },
      ],
    });
    await renderThread();
    await type('See @');
    await afterPause();
    expect(completePath).toHaveBeenCalledWith(expect.objectContaining({ word: '@' }));
    expect(screen.getByRole('option', { name: /@diff/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /@hermes/ })).toBeNull();

    await act(async () => fireEvent.click(screen.getByRole('option', { name: /@url:/ })));
    expect(input().value).toBe('See @url:');
    completePath.mockClear();
    await afterPause();
    expect(completePath).toHaveBeenCalledWith(expect.objectContaining({ word: '@url:' }));
  });

  it('inserts a finished reference kind with a space after it', async () => {
    completePath.mockResolvedValue({ success: true, items: [{ text: '@diff', display: '@diff', meta: 'git diff' }] });
    await renderThread();
    await type('See @di');
    await afterPause();
    await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
    expect(input().value).toBe('See @diff ');
  });

  it('closes once a space follows a word no agent name matches, without asking for files again', async () => {
    await renderThread();
    await type('Compare @file:letters/acme.md');
    await afterPause();
    expect(menu()).not.toBeNull();
    completePath.mockClear();

    await type('Compare @file:letters/acme.md please');
    // Gone at once: the file list for the word before the space isn't left showing.
    expect(menu()).toBeNull();
    await afterPause();
    expect(completePath).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
  });

  it('sends on Enter after the space rather than choosing a file', async () => {
    await renderThread();
    await type('Read @file:letters/acme.md');
    await afterPause();
    await type('Read @file:letters/acme.md now');
    await act(async () => fireEvent.keyDown(input(), { key: 'Enter' }));
    // A stale file list would turn the text into 'Read @file:letters/acme.md ', dropping "now".
    expect(input().value).not.toBe('Read @file:letters/acme.md ');
    expect(menu()).toBeNull();
  });

  it('still matches an agent name with a space in it, without asking for files', async () => {
    await renderThread();
    await type('Ask @Research As');
    await afterPause();
    expect(screen.getByRole('option', { name: /Research Assistant/ })).toBeTruthy();
    expect(completePath).not.toHaveBeenCalled();
  });
});
