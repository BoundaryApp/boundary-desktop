import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ipcCalls from './ipcCalls';
import {
  listAgents,
  listChannels,
  listThreads,
  renderScreen,
  sessionsChanged,
  setUpScreen,
  tearDownScreen,
} from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));

// ADR 0070 §9, §14: when an import ends, main tells every window the sessions changed
// (`onImported` → `broadcastSessionsChanged`), and the open chat screen lists the imported chats,
// rooms and created agents without a restart.

describe('WorkbenchChatScreen after Import history', () => {
  beforeEach(setUpScreen);
  afterEach(tearDownScreen);

  it('shows imported chats, rooms and agents once main says the sessions changed', async () => {
    await renderScreen();
    expect(screen.queryByText('Imported launch notes')).toBeNull();
    expect(screen.queryAllByText(/plans/)).toEqual([]);

    // What main answers once the stack has imported and Boundary's records are reapplied.
    const { threads } = (await listThreads()) as { threads: unknown[] };
    listThreads.mockResolvedValue({
      success: true,
      threads: [
        ...threads,
        {
          id: 's-imported',
          title: 'Imported launch notes',
          source: 'boundary',
          agentSlug: 'assistant',
          kind: 'hermes',
          projectId: 'p1',
          updatedAt: new Date(Date.now() - 60_000).toISOString(),
        },
        // A room comes back as its session, titled from the room (annotateThreadsWithAgents).
        {
          id: 's-room',
          title: '#plans',
          source: 'boundary',
          agentSlug: 'assistant',
          kind: 'channel',
          channelId: 'r-1',
          channelSlug: 'plans',
          projectId: 'p1',
          updatedAt: new Date(Date.now() - 120_000).toISOString(),
        },
      ],
    });
    listChannels.mockResolvedValue({
      success: true,
      channels: [
        { id: 'r-1', slug: 'plans', title: 'Plans', sessionId: 's-room', memberSlugs: [], createdAt: 'c', updatedAt: 'c', projectId: 'p1' },
      ],
      lastOpened: null,
    });
    const before = listAgents.mock.calls.length;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        for (const cb of [...sessionsChanged]) cb();
        await vi.advanceTimersByTimeAsync(400);
      });
    } finally {
      vi.useRealTimers();
    }
    await ipcCalls.settle();

    expect(listAgents.mock.calls.length).toBeGreaterThan(before);
    expect(screen.getByText('Imported launch notes')).toBeTruthy();
    expect(screen.getAllByText(/plans/).length).toBeGreaterThan(0);
  });
});
