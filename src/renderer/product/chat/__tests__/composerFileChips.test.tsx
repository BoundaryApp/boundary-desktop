import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';

let bridge: FakeBridge;
let chat: FakeHermesChat;

const project = {
  id: 'p1',
  name: 'Job Search',
  hostPath: '/Users/ada/Job Search',
  containerPath: '/opt/projects/job-search',
} as HermesProjectRecord;

beforeEach(() => {
  // Text with an `@` that starts a word opens the @ menu, which asks the project for matching
  // files after 150ms. A slow run reaches that timer before the test ends.
  ({ bridge, chat } = installChatBridge('s1', {
    projects: { completePath: ipcCalls.track(vi.fn().mockResolvedValue({ success: true, items: [] })) },
  }));
  chat.history = [
    { role: 'user', content: 'Write the letters', rowId: 1 },
    { role: 'assistant', content: 'Done.', rowId: 2, files: ['/opt/projects/job-search/letters/acme.md'] },
  ];
});

afterEach(async () => {
  await ipcCalls.settle();
  cleanup();
  expect(bridge.unfaked).toEqual([]);
});

type Insert = { relPath: string; seq: number } | null;

function Thread({
  insert,
  onOpenProjectFile,
  onChatFilesChange,
}: {
  insert: Insert;
  onOpenProjectFile?: (rel: string) => void;
  onChatFilesChange?: (files: unknown) => void;
}) {
  return (
    <HostedChatRuntime sessionId="s1">
      <WorkbenchThread
        {...threadProps({
          sessionId: 's1',
          activeProject: project,
          projects: [project],
          activeProjectId: 'p1',
          onOpenProjectFile,
          composerInsert: insert,
          onChatFilesChange,
        })}
      />
    </HostedChatRuntime>
  );
}

const input = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const chips = () => screen.queryByRole('list', { name: 'Files in this message' });

describe('Add to chat in the composer (ADR 0078 §6)', () => {
  it('adds an @file: reference once per request and shows it as a chip', async () => {
    const view = render(<Thread insert={null} />);
    await ipcCalls.settle();
    expect(chips()).toBeNull();

    view.rerender(<Thread insert={{ relPath: 'letters/acme.md', seq: 1 }} />);
    await ipcCalls.settle();
    expect(input().value).toBe('@file:letters/acme.md ');
    expect(within(chips()!).getByText('acme.md')).toBeTruthy();

    // Quoted when the path has a space, as Hermes reads it back whole.
    view.rerender(<Thread insert={{ relPath: 'notes/week 49.md', seq: 2 }} />);
    await ipcCalls.settle();
    expect(input().value).toBe('@file:letters/acme.md @file:`notes/week 49.md` ');
    expect(within(chips()!).getAllByRole('listitem')).toHaveLength(2);

    // The same file again adds nothing; a rerender with the same request adds nothing either.
    view.rerender(<Thread insert={{ relPath: 'letters/acme.md', seq: 3 }} />);
    view.rerender(<Thread insert={{ relPath: 'letters/acme.md', seq: 3 }} />);
    await ipcCalls.settle();
    expect(within(chips()!).getAllByRole('listitem')).toHaveLength(2);
  });

  it('removes the reference from the text when its chip is removed', async () => {
    const view = render(<Thread insert={null} />);
    await ipcCalls.settle();
    await act(async () => fireEvent.change(input(), { target: { value: 'Compare @file:a.md with @file:b.md please' } }));
    expect(within(chips()!).getAllByRole('listitem')).toHaveLength(2);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove a.md from the message' })));
    expect(input().value).toBe('Compare with @file:b.md please');
    view.unmount();
  });

  it('removes a reference after text was typed before it', async () => {
    const view = render(<Thread insert={null} />);
    await ipcCalls.settle();
    view.rerender(<Thread insert={{ relPath: 'a.md', seq: 1 }} />);
    await ipcCalls.settle();
    expect(input().value).toBe('@file:a.md ');
    await act(async () => fireEvent.change(input(), { target: { value: 'Please read @file:a.md ' } }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove a.md from the message' })));
    expect(input().value).toBe('Please read ');
  });
});

describe('Files line names (ADR 0078 §7)', () => {
  it('are buttons that open the preview when the screen can show one', async () => {
    const onOpenProjectFile = vi.fn();
    render(<Thread insert={null} onOpenProjectFile={onOpenProjectFile} />);
    await ipcCalls.settle();
    const files = within(screen.getByLabelText('Files written'));
    await act(async () => fireEvent.click(files.getByRole('button', { name: 'letters/acme.md' })));
    expect(onOpenProjectFile).toHaveBeenCalledWith('letters/acme.md');
  });

  it('stay text without one', async () => {
    render(<Thread insert={null} />);
    await ipcCalls.settle();
    const files = within(screen.getByLabelText('Files written'));
    expect(files.queryByRole('button', { name: 'letters/acme.md' })).toBeNull();
    expect(files.getByText('letters/acme.md')).toBeTruthy();
  });
});

describe("The chat's changed files for Recent (ADR 0078 §3)", () => {
  it('reports every reply\'s files newest first, from reloaded history, and null on unmount', async () => {
    chat.history = [
      { role: 'user', content: 'Write the letters', rowId: 1 },
      {
        role: 'assistant',
        content: 'Done.',
        rowId: 2,
        files: ['/opt/projects/job-search/letters/acme.md', '/opt/projects/job-search/plan.md'],
      },
      { role: 'user', content: 'And the notes', rowId: 3 },
      {
        role: 'assistant',
        content: 'Done.',
        rowId: 4,
        files: ['/opt/projects/job-search/notes.md', '/opt/projects/other/x.md', '/opt/projects/job-search/plan.md'],
      },
    ];
    const onChatFilesChange = vi.fn();
    const view = render(<Thread insert={null} onChatFilesChange={onChatFilesChange} />);
    await ipcCalls.settle();
    expect(onChatFilesChange).toHaveBeenLastCalledWith({
      sessionId: 's1',
      projectId: 'p1',
      relPaths: ['plan.md', 'notes.md', 'letters/acme.md'],
    });
    view.unmount();
    expect(onChatFilesChange).toHaveBeenLastCalledWith(null);
  });
});
