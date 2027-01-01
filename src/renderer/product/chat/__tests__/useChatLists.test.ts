import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { ChatScreenSnapshot } from '../chatScreenCache';

const listThreads = vi.fn();
const listAgents = vi.fn();
const listChannels = vi.fn();
const listMentions = vi.fn();
const markMentionsSeen = vi.fn();
const sessionsChanged = new Set<() => void>();
const agentsChanged = new Set<() => void>();

stubElectronAPI({
  hermesChat: {
    listThreads: (...args: unknown[]) => listThreads(...args),
    listMentions: (...args: unknown[]) => listMentions(...args),
    markMentionsSeen: (...args: unknown[]) => markMentionsSeen(...args),
    onSessionsChanged: (cb: () => void) => {
      sessionsChanged.add(cb);
      return () => sessionsChanged.delete(cb);
    },
  },
  agents: {
    list: (...args: unknown[]) => listAgents(...args),
    onChanged: (cb: () => void) => {
      agentsChanged.add(cb);
      return () => agentsChanged.delete(cb);
    },
  },
  channels: { list: (...args: unknown[]) => listChannels(...args) },
});

import { useChatIds } from '../useChatIds';
import { CHAT_LIST_FALLBACK_POLL_MS } from '../chatListRefresh';
import { useChatLists } from '../useChatLists';

const chat = (id: string) => ({
  id,
  title: id,
  agentSlug: 'assistant',
  kind: 'hermes' as const,
  updatedAt: '2026-10-01T00:00:00.000Z',
});

function renderLists(cached: ChatScreenSnapshot | null = null) {
  return renderHook(() => {
    const ids = useChatIds(cached);
    return { ids, lists: useChatLists(cached, ids) };
  });
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useChatLists', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionsChanged.clear();
    agentsChanged.clear();
    listThreads.mockReset().mockResolvedValue({ success: true, threads: [chat('t1')] });
    listAgents.mockReset().mockResolvedValue({ success: true, agents: [], standingDmByAgent: {} });
    listChannels
      .mockReset()
      .mockResolvedValue({ success: true, channels: [], lastOpened: null });
    listMentions.mockReset().mockResolvedValue({ success: true, mentions: [] });
    markMentionsSeen.mockReset().mockResolvedValue({ success: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the rail seeded from the snapshot when the first chat list fails', async () => {
    listThreads.mockResolvedValue({ success: false, error: 'gateway down' });
    const cached: ChatScreenSnapshot = {
      threads: [chat('t-cached')],
      activeThreadId: 't-cached',
      idAliases: {},
      agents: [],
      standingDmByAgent: {},
      channels: [],
      mentions: [],
      projects: [],
      activeProjectId: null,
      orchestratorSlug: null,
    };
    const { result } = renderLists(cached);
    await flush();
    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(result.current.lists.threadError).toBe('gateway down');
    expect(result.current.lists.threads.map((t) => t.id)).toEqual(['t-cached']);
  });

  it('lands once on mount and leaves where it landed to later refreshes', async () => {
    const { result } = renderLists();
    await flush();
    expect(result.current.ids.activeThreadId).toBe('t1');

    act(() => result.current.ids.setActiveThreadId(null));
    act(() => {
      for (const cb of sessionsChanged) cb();
    });
    await flush(500);
    expect(listThreads).toHaveBeenCalledTimes(2);
    expect(result.current.ids.activeThreadId).toBeNull();
  });

  it('re-lists everything after sessions-changed, not on a 12 s timer', async () => {
    renderLists();
    await flush();
    const calls = () => [
      listThreads.mock.calls.length,
      listAgents.mock.calls.length,
      listChannels.mock.calls.length,
      listMentions.mock.calls.length,
    ];
    expect(calls()).toEqual([1, 1, 1, 1]);

    await flush(12_000);
    expect(calls()).toEqual([1, 1, 1, 1]);

    act(() => {
      for (const cb of sessionsChanged) cb();
    });
    await flush(500);
    expect(calls()).toEqual([2, 2, 2, 2]);
  });

  it('lists agents again, and only agents, when main says an agent was renamed', async () => {
    const { result } = renderLists();
    await flush();
    const builtin = {
      slug: 'assistant',
      displayName: 'Hermes',
      handle: 'Hermes',
      role: '',
      builtIn: true,
      createdAt: '',
    };
    listAgents.mockResolvedValue({
      success: true,
      agents: [{ ...builtin, displayName: 'Marlow', handle: 'Marlow' }],
      standingDmByAgent: {},
    });

    act(() => {
      for (const cb of agentsChanged) cb();
    });
    await flush();

    expect(listAgents).toHaveBeenCalledTimes(2);
    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(result.current.lists.agents.map((a) => a.displayName)).toEqual(['Marlow']);
  });

  it('keeps a slow fallback poll of the chat list only', async () => {
    renderLists();
    await flush();
    await flush(CHAT_LIST_FALLBACK_POLL_MS);
    expect(listThreads).toHaveBeenCalledTimes(2);
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(listChannels).toHaveBeenCalledTimes(1);
    expect(listMentions).toHaveBeenCalledTimes(1);
  });

  it('reads the lists again when a channel was made while they were loading', async () => {
    const { result } = renderLists();
    await flush();
    const room = {
      id: 'c-new',
      slug: 'new-room',
      title: 'New room',
      sessionId: 's-new',
      memberSlugs: ['assistant'],
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    };
    const roomChat = { ...chat('s-new'), kind: 'channel' as const, channelId: 'c-new' };
    // Main answers the channels at once, before the new one exists; the chats take Hermes a while.
    let answerThreads: (value: unknown) => void = () => undefined;
    listThreads.mockImplementationOnce(() => new Promise((resolve) => (answerThreads = resolve)));
    act(() => {
      for (const cb of sessionsChanged) cb();
    });
    await flush(500);
    expect(listChannels).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.lists.setChannels((prev) => [room, ...prev]);
      result.current.lists.setThreads((prev) => [roomChat, ...prev]);
    });
    listChannels.mockResolvedValue({ success: true, channels: [room], lastOpened: null });
    listThreads.mockResolvedValue({ success: true, threads: [roomChat, chat('t1')] });
    await act(async () => answerThreads({ success: true, threads: [chat('t1')] }));
    await flush();

    expect(result.current.lists.channels.map((c) => c.id)).toEqual(['c-new']);
    expect(result.current.lists.threads.map((t) => t.id)).toEqual(['s-new', 't1']);
    expect(listChannels).toHaveBeenCalledTimes(3);
  });

  it('keeps a chat made while the fallback poll was listing', async () => {
    const { result } = renderLists();
    await flush();
    let answerThreads: (value: unknown) => void = () => undefined;
    listThreads.mockImplementationOnce(() => new Promise((resolve) => (answerThreads = resolve)));
    await flush(CHAT_LIST_FALLBACK_POLL_MS);
    act(() => result.current.lists.setThreads((prev) => [chat('t-new'), ...prev]));
    listThreads.mockResolvedValue({ success: true, threads: [chat('t-new'), chat('t1')] });
    await act(async () => answerThreads({ success: true, threads: [chat('t1')] }));
    await flush();
    expect(result.current.lists.threads.map((t) => t.id)).toEqual(['t-new', 't1']);
  });

  it('clears the rail count when Mentions is opened, even if main cannot store that', async () => {
    vi.setSystemTime(new Date('2026-10-02T00:00:00.000Z'));
    listMentions.mockResolvedValue({
      success: true,
      mentions: [
        {
          id: 'post-1:helper',
          channelId: 'c1',
          channelSlug: 'general',
          sessionId: 's1',
          agentSlug: 'helper',
          text: 'Made-up question',
          at: '2026-10-01T00:00:00.000Z',
          status: 'replied',
          reply: { text: 'Made-up answer', at: '2026-10-01T00:01:00.000Z' },
          unseen: true,
        },
      ],
    });
    markMentionsSeen.mockRejectedValue(new Error('store write failed'));
    const { result } = renderLists();
    await flush();
    expect(result.current.lists.mentionsUnseen).toBe(1);

    await act(() => result.current.lists.markMentionsSeen());
    expect(markMentionsSeen).toHaveBeenCalledTimes(1);
    expect(result.current.lists.mentionsUnseen).toBe(0);
  });
});
