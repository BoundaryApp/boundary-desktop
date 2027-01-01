import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantRuntimeProvider, useLocalRuntime } from '@assistant-ui/react';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';

vi.mock('streamdown', () => ({
  Streamdown: ({ children }: { children: string }) => <div>{children}</div>,
}));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

stubElectronAPI({
  hermesChat: {
    listPendingCredentialRequests: vi.fn(async () => []),
    getSessionInference: vi.fn(async () => ({ success: true, override: null, resolved: null, marks: [], poolTurns: [], turnWindows: [] })),
  },
  onboarding: { getStatus: vi.fn().mockResolvedValue({ configured: true, slots: {} }) },
});

import { WorkbenchThread } from '../WorkbenchThread';
import { threadProps } from './threadHarness';

const profile = (slug: string, displayName: string, builtIn = false): AgentProfile => ({
  slug,
  displayName,
  handle: displayName,
  role: 'Helps.',
  builtIn,
  createdAt: '2026-12-01T00:00:00.000Z',
});
const agents = [profile('assistant', 'Marlow', true), profile('ana-2', 'Ana'), profile('theo', 'Theo')];
const deletedAgents = [{ slug: 'ana', displayName: 'Ana', handle: 'Ana', deletedAt: '2026-12-28T00:00:00.000Z' }];
const channel: ChannelRecord = {
  id: 'ch1',
  slug: 'research',
  title: 'research',
  sessionId: 's1',
  memberSlugs: ['ana-2', 'theo'],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const adapter = {
  async *run() {
    yield { content: [{ type: 'text' as const, text: 'ok' }] };
  },
};

const Channel: React.FC<{ custom: Record<string, unknown> }> = ({ custom }) => {
  const runtime = useLocalRuntime(adapter, {
    initialMessages: [
      { role: 'user', content: '@Ana pricing?' },
      { role: 'assistant', content: 'Two vendors.', metadata: { custom } },
    ],
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread {...threadProps({ sessionId: 's1', kind: 'channel', channel, agents, deletedAgents })} />
    </AssistantRuntimeProvider>
  );
};

/** The speaker lines of the channel's one answer, with whether each carries a mark. */
const speakers = async (custom: Record<string, unknown>) => {
  render(<Channel custom={custom} />);
  return waitFor(() => {
    const lines = [...document.querySelectorAll('.wb-msg.is-assistant .wb-who')];
    expect(lines.length).toBeGreaterThan(0);
    return lines.map((line) => [line.textContent, line.querySelector('.wb-kind-mark') !== null]);
  });
};

describe('a reply from a deleted agent', () => {
  afterEach(() => cleanup());

  it('keeps its name, marked as deleted, and has no mark', async () => {
    expect(await speakers({ agentSlug: 'ana' })).toEqual([['Ana (deleted)', false]]);
  });

  it('is told apart from the replies around it in one wake', async () => {
    const segments = [
      { agentSlug: 'ana', text: 'Two vendors.' },
      { agentSlug: 'ana-2', text: 'Three now.' },
    ];
    expect(await speakers({ segments })).toEqual([
      ['Ana (deleted)', false],
      ['Ana', true],
    ]);
  });

  it('is not what a new agent of the same name, or nobody known, gets', async () => {
    expect(await speakers({ agentSlug: 'ana-2' })).toEqual([['Ana', true]]);
    cleanup();
    const [[unknown]] = await speakers({ agentSlug: 'zed' });
    expect(unknown).not.toContain('deleted');
  });
});
