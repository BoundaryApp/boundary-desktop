import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantRuntimeProvider, useLocalRuntime } from '@assistant-ui/react';
import type { CodingProgressEvent } from '../../../../shared/types/codingProgress';
import type { IpcResult } from '../../../../shared/ipc/result';
import type { FakeBridge } from '../../../__tests__/fakeBridge';
import { installChatBridge, threadProps } from './threadHarness';

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';

const NOW = 1_800_000_000_000;
const turn = { requestId: 'r1', sessionId: 's1' };
const adapter = {
  async *run() {
    yield { content: [{ type: 'text' as const, text: 'ok' }] };
  },
};
const open = vi.fn<(id: string) => Promise<IpcResult>>();
let bridge: FakeBridge;

const Harness: React.FC<{ sessionId?: string }> = ({ sessionId = 's1' }) => (
  <AssistantRuntimeProvider runtime={useLocalRuntime(adapter)}>
    <WorkbenchThread {...threadProps({ sessionId })} />
  </AssistantRuntimeProvider>
);

const progress = (over: Partial<CodingProgressEvent> = {}): Promise<void> =>
  bridge.emit('hermes-chat:coding-progress', {
    ...turn,
    taskId: 'T',
    toolId: 't1',
    startedAt: NOW - 360_000,
    lastActivityAt: NOW - 4_000,
    state: 'working',
    step: { tool: 'shell', detail: 'npm test' },
    stepRunning: true,
    output: '',
    openCodeSessionId: 'ses_a',
    ...over,
  }) as Promise<void>;

const panels = () => [...document.querySelectorAll('.wb-coding')];
const line = () => document.querySelector('.wb-coding-line')?.textContent;
const activity = () => document.querySelector('.wb-coding-activity')!;

async function startTool() {
  await bridge.emit('hermes-chat:phase', { ...turn, phase: 'tool', toolName: 'mcp__opencode__coding_wait_for_task' });
  await bridge.emit('hermes-chat:tool', {
    ...turn,
    toolId: 't1',
    name: 'mcp__opencode__coding_wait_for_task',
    status: 'running',
  });
}

describe('the coding progress panel', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
    open.mockReset().mockResolvedValue({ success: true });
    ({ bridge } = installChatBridge('s1', { codingTasks: { open } }));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    expect(bridge.unfaked).toEqual([]);
  });

  it('shows elapsed time, last activity and the current step under the tool card', async () => {
    render(<Harness />);
    await startTool();
    await progress();
    expect(line()).toBe('OpenCode · Working · 6m· last activity 4s ago· now: shell npm test');
    expect(panels()).toHaveLength(1);
    expect(panels()[0].closest('.wb-tool')?.previousElementSibling?.querySelector('.meta')).toBeTruthy();
  });

  it('asks main to open the task’s session on a press only, and says why it couldn’t', async () => {
    render(<Harness />);
    await startTool();
    await progress();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Open in OpenCode'));
    expect(open.mock.calls).toEqual([['ses_a']]);
    open.mockResolvedValue({ success: false, error: 'OpenCode isn’t answering. Try again in a moment.' });
    await act(async () => void fireEvent.click(screen.getByText('Open in OpenCode')));
    expect(screen.getByText('OpenCode isn’t answering. Try again in a moment.')).toBeTruthy();
  });

  it('shows a permission wait or a retry in place of the step', async () => {
    render(<Harness />);
    await startTool();
    await progress({ state: 'waiting-permission' });
    expect(line()).toContain('waiting for permission');
    expect(line()).not.toContain('npm test');
    await progress({ state: 'retrying', retryMessage: 'Overloaded' });
    expect(line()).toContain('retrying: Overloaded');
    expect(line()).not.toContain('npm test');
  });

  it('follows new output while open, unless the reader scrolled up', async () => {
    render(<Harness />);
    await startTool();
    await progress({ output: 'First' });
    expect(screen.queryByText('First')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Output' }));
    const box = screen.getByLabelText('OpenCode output');
    expect(box.textContent).toBe('First');
    let height = 500;
    Object.defineProperty(box, 'scrollHeight', { get: () => height });
    Object.defineProperty(box, 'clientHeight', { get: () => 200 });
    await progress({ output: 'First Second' });
    expect(box.scrollTop).toBe(500);
    box.scrollTop = 40;
    fireEvent.scroll(box);
    height = 900;
    await progress({ output: 'First Second Third' });
    expect(box.scrollTop).toBe(40);
    box.scrollTop = 690;
    fireEvent.scroll(box);
    height = 1_000;
    await progress({ output: 'First Second Third Fourth' });
    expect(box.scrollTop).toBe(1_000);
  });

  it('stays open, with its place and focus, when the agent waits on the task again', async () => {
    render(<Harness />);
    await startTool();
    await progress({ output: 'First' });
    const toggle = screen.getByRole('button', { name: 'Output' });
    fireEvent.click(toggle);
    toggle.focus();
    const box = screen.getByLabelText('OpenCode output');
    await bridge.emit('hermes-chat:phase', { ...turn, phase: 'preparing' });
    await bridge.emit('hermes-chat:tool', { ...turn, toolId: 't2', name: 'mcp__opencode__coding_wait_for_task', status: 'running' });
    await progress({ output: 'First', toolId: 't2' });
    expect(screen.getByLabelText('OpenCode output')).toBe(box);
    expect(document.activeElement).toBe(toggle);
  });

  it('turns last activity amber after 3 minutes without an event', async () => {
    render(<Harness />);
    await startTool();
    await progress({ lastActivityAt: NOW });
    act(() => void vi.advanceTimersByTime(179_000));
    expect(activity().hasAttribute('data-quiet')).toBe(false);
    act(() => void vi.advanceTimersByTime(1_000));
    expect(activity().hasAttribute('data-quiet')).toBe(true);
    await progress({ lastActivityAt: NOW + 180_000 });
    expect(activity().hasAttribute('data-quiet')).toBe(false);
  });

  it.each([
    ['done', 'OpenCode · Finished in 8m· last step: shell npm test'],
    ['failed', 'OpenCode · Failed after 8m· last step: shell npm test'],
    ['stopped', 'OpenCode · Stopped after 8m· last step: shell npm test'],
  ] as const)('collapses to one line when the task is %s', async (state, text) => {
    render(<Harness />);
    await startTool();
    await progress();
    await progress({ state, endedAt: NOW + 120_000 });
    expect(panels()[0].textContent).toBe(text);
    expect(screen.queryByText('Open in OpenCode')).toBeNull();
  });

  it('keeps the panel through preparing, on its own, and drops it when the turn is done', async () => {
    render(<Harness />);
    await startTool();
    await progress();
    await bridge.emit('hermes-chat:phase', { ...turn, phase: 'preparing' });
    expect(panels()).toHaveLength(1);
    await bridge.emit('hermes-chat:phase', { ...turn, phase: 'done' });
    expect(panels()).toHaveLength(0);
  });

  it('stays out of another chat and is there on return, with no new event', async () => {
    const { rerender } = render(<Harness />);
    await startTool();
    await progress();
    await act(async () => rerender(<Harness sessionId="s2" />));
    expect(panels()).toHaveLength(0);
    await act(async () => rerender(<Harness />));
    expect(panels()).toHaveLength(1);
  });

  it('shows two tasks of one turn apart', async () => {
    render(<Harness />);
    await startTool();
    await progress();
    await progress({ taskId: 'U', toolId: 't2', step: { tool: 'read', detail: 'a.ts' } });
    expect(panels().map((p) => p.textContent?.includes('a.ts'))).toEqual([false, true]);
  });
});
