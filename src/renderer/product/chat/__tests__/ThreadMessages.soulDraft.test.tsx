import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantRuntimeProvider, useLocalRuntime } from '@assistant-ui/react';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { HermesChatBreakdownResult } from '../../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';

vi.mock('streamdown', () => ({
  Streamdown: ({ children }: { children: string }) => <div>{children}</div>,
}));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

const readSoul = vi.fn();

stubElectronAPI({
  hermesChat: {
    listPendingCredentialRequests: vi.fn(async () => []),
    getContextBreakdown: async (): Promise<HermesChatBreakdownResult> => ({
      success: true,
      breakdown: { categories: [], contextUsed: 0, contextMax: 0, contextPercent: 0, contextEstimated: false },
    }),
    getSessionInference: vi.fn(async () => ({ success: true, override: null, resolved: null, marks: [], poolTurns: [], turnWindows: [] })),
  },
  onboarding: {
    getStatus: vi.fn().mockResolvedValue({ configured: true, slots: {} }),
    probeSlotHealth: vi.fn(async () => ({ health: 'reachable' })),
  },
  projects: { completePath: vi.fn().mockResolvedValue({ success: true, items: [] }) },
  agents: { readSoul: (...a: unknown[]) => readSoul(...a) },
});

import { WorkbenchThread } from '../WorkbenchThread';
import { resetSoulDraftCardsForTests } from '../ThreadMessages';

const hob: AgentProfile = {
  slug: 'assistant',
  displayName: 'Marlow',
  handle: 'hob',
  role: 'Built-in.',
  builtIn: true,
  createdAt: '1970-01-01T00:00:00.000Z',
};
const scout: AgentProfile = {
  slug: 'scout',
  displayName: 'Scout',
  handle: 'scout',
  role: 'Finds things.',
  builtIn: false,
  createdAt: '2026-12-04T00:00:00.000Z',
};

const adapter = {
  async *run() {
    yield { content: [{ type: 'text' as const, text: 'ok' }] };
  },
};

type Apply = (p: { slug: string; soul: string; baseHash: string }) => Promise<'applied' | 'conflict' | 'failed'>;

const beta: AgentProfile = { ...scout, slug: 'beta', displayName: 'Beta', handle: 'beta' };

type Message = { role: 'user' | 'assistant'; content: string; metadata?: { custom: Record<string, unknown> } };

const Harness: React.FC<{
  reply: string;
  messages?: Message[];
  agent?: AgentProfile | null;
  kind?: 'channel' | 'dm' | 'hermes';
  onApply?: Apply;
  onReview?: (slug: string, soul: string) => void;
  onCreate?: (payload: unknown) => void;
}> = ({ reply, messages, agent = hob, kind, onApply, onReview, onCreate }) => {
  const runtime = useLocalRuntime(adapter, {
    initialMessages: messages ?? [
      { role: 'user', content: 'change it' },
      { role: 'assistant', content: reply },
    ],
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread
        sessionId="s1"
        threadTitle="Assistant"
        activeProject={null}
        projects={[]}
        activeProjectId={null}
        agents={[hob, scout, beta]}
        agent={agent}
        {...(kind ? { kind } : {})}
        toolsEnabled
        onToolsEnabledChange={() => undefined}
        onSelectProject={() => undefined}
        onClearProject={() => undefined}
        onNewProject={() => undefined}
        onCreateAgentFromDraft={onCreate ?? (() => undefined)}
        onEditAgentDraft={() => undefined}
        onApplySoulDraft={onApply}
        onReviewSoulDraft={onReview}
      />
    </AssistantRuntimeProvider>
  );
};

const soulDraft = (agentLine: string | null, soul = '# Marlow\n\nKinder now.') =>
  ['Here is a new soul.', '', '```soul-draft', ...(agentLine ? [agentLine] : []), 'soul:', soul, '```'].join('\n');

beforeEach(() => {
  resetSoulDraftCardsForTests();
  readSoul.mockReset();
  readSoul.mockImplementation(async ({ slug }: { slug: string }) => ({
    success: true,
    text: `soul of ${slug}`,
    hash: `hash-${slug}`,
    missing: false,
    legacyRules: false,
  }));
});
afterEach(() => cleanup());

describe('soul drafts in the thread (ADR 0075 §5, §6)', () => {
  it('says so when the current soul can\'t be read, and Review still works', async () => {
    readSoul.mockImplementation(async () => ({ success: false, error: 'stack offline' }));
    const onApply = vi.fn<Apply>(async () => 'applied');
    const onReview = vi.fn();
    render(<Harness reply={soulDraft(null)} onApply={onApply} onReview={onReview} />);
    expect(await screen.findByText('Couldn’t read the current soul, so Apply is off. Use Review.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(onReview).toHaveBeenCalledWith('assistant', '# Marlow\n\nKinder now.');
    expect(onApply).not.toHaveBeenCalled();
  });

  it('says so when reading the current soul throws', async () => {
    readSoul.mockImplementation(async () => {
      throw new Error('ipc gone');
    });
    render(<Harness reply={soulDraft(null)} onApply={vi.fn<Apply>()} onReview={vi.fn()} />);
    expect(await screen.findByText('Couldn’t read the current soul, so Apply is off. Use Review.')).toBeTruthy();
  });

  it('agent-draft card shows the start of its soul and Create passes it', async () => {
    const onCreate = vi.fn();
    const reply = ['```agent-draft', 'displayName: Ranger', 'handle: ranger', 'role: Walks.', 'soul:', '# Ranger', '', 'Walks far.', '```'].join('\n');
    render(<Harness reply={reply} onCreate={onCreate} />);
    expect(await screen.findByText(/Walks far\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    expect(onCreate).toHaveBeenCalledWith({
      displayName: 'Ranger',
      handle: 'ranger',
      role: 'Walks.',
      soul: '# Ranger\n\nWalks far.',
    });
  });

  it('soul-draft without agent: targets the speaking agent', async () => {
    const onApply = vi.fn<Apply>(async () => 'applied');
    render(<Harness reply={soulDraft(null)} onApply={onApply} onReview={vi.fn()} />);
    expect(await screen.findByText('New soul for Marlow')).toBeTruthy();
    expect(screen.queryByText(/soul-draft/)).toBeNull();
    await waitFor(() => expect(readSoul).toHaveBeenCalledWith({ slug: 'assistant' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(onApply).toHaveBeenCalledWith({ slug: 'assistant', soul: '# Marlow\n\nKinder now.', baseHash: 'hash-assistant' })
    );
    expect(await screen.findByText('Applied. New chats use it.')).toBeTruthy();
  });

  it('soul-draft with agent: resolves the handle', async () => {
    const onReview = vi.fn();
    render(<Harness reply={soulDraft('agent: @Scout', '# Scout\n\nSharper.')} onApply={vi.fn()} onReview={onReview} />);
    expect(await screen.findByText('New soul for Scout')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(onReview).toHaveBeenCalledWith('scout', '# Scout\n\nSharper.');
  });

  it('unknown handle renders no card', async () => {
    render(<Harness reply={soulDraft('agent: nobody')} onApply={vi.fn()} onReview={vi.fn()} />);
    expect(await screen.findByText(/```soul-draft/)).toBeTruthy();
    expect(screen.queryByText(/New soul for/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
  });

  it('Apply refuses when the soul changed since render', async () => {
    const onApply = vi.fn<Apply>(async () => 'conflict');
    const onReview = vi.fn();
    render(<Harness reply={soulDraft('agent: scout', '# Scout\n\nSharper.')} onApply={onApply} onReview={onReview} />);
    await waitFor(() => expect(readSoul).toHaveBeenCalledWith({ slug: 'scout' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('SOUL.md changed since this was proposed.')).toBeTruthy();
    expect(onApply).toHaveBeenCalledWith({ slug: 'scout', soul: '# Scout\n\nSharper.', baseHash: 'hash-scout' });
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(onReview).toHaveBeenCalledWith('scout', '# Scout\n\nSharper.');
  });

  it('reads the hash once, not again on Apply', async () => {
    const onApply = vi.fn<Apply>(async () => 'applied');
    render(<Harness reply={soulDraft('agent: scout')} onApply={onApply} onReview={vi.fn()} />);
    await waitFor(() => expect(readSoul).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(onApply).toHaveBeenCalled());
    expect(readSoul).toHaveBeenCalledTimes(1);
  });

  it('long proposals show six lines behind Show more', async () => {
    const soul = ['# Scout', '1', '2', '3', '4', '5', 'seventh line'].join('\n');
    render(<Harness reply={soulDraft('agent: scout', soul)} onApply={vi.fn()} onReview={vi.fn()} />);
    await screen.findByText('New soul for Scout');
    expect(screen.queryByText(/seventh line/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getByText(/seventh line/)).toBeTruthy();
  });

  it('in a room wake, a soul-draft with no agent: targets its own section’s speaker', async () => {
    const alphaText = 'Alpha here.';
    const betaText = soulDraft(null, '# Beta\n\nNew.');
    const messages: Message[] = [
      { role: 'user', content: '@scout @beta' },
      {
        role: 'assistant',
        content: `${alphaText}\n\n${betaText}`,
        metadata: {
          custom: {
            agentSlug: 'scout',
            segments: [
              { agentSlug: 'scout', text: alphaText },
              { agentSlug: 'beta', text: betaText },
            ],
          },
        },
      },
    ];
    render(<Harness reply="" messages={messages} agent={null} kind="channel" onApply={vi.fn()} onReview={vi.fn()} />);
    expect(await screen.findByText('New soul for Beta')).toBeTruthy();
    expect(screen.queryByText('New soul for Scout')).toBeNull();
  });

  it('a room reply with no recorded speaker gets no soul card', async () => {
    render(<Harness reply={soulDraft(null)} agent={null} kind="channel" onApply={vi.fn()} onReview={vi.fn()} />);
    expect(await screen.findByText(/```soul-draft/)).toBeTruthy();
    expect(screen.queryByText(/New soul for/)).toBeNull();
  });

  it('dismissing one proposal leaves a later one that starts the same', async () => {
    const head = '# Scout\n\nFinds things, carefully and well, always.';
    const messages: Message[] = [
      { role: 'user', content: 'v1' },
      { role: 'assistant', content: soulDraft('agent: scout', `${head}\n\nVersion one.`) },
      { role: 'user', content: 'v2' },
      { role: 'assistant', content: soulDraft('agent: scout', `${head}\n\nVersion two.`) },
    ];
    render(<Harness reply="" messages={messages} onApply={vi.fn()} onReview={vi.fn()} />);
    await waitFor(() => expect(screen.getAllByText('New soul for Scout')).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]);
    await waitFor(() => expect(screen.getAllByText('New soul for Scout')).toHaveLength(1));
  });

  it('a card that mounts again keeps the hash it first read', async () => {
    const onApply = vi.fn<Apply>(async () => 'conflict');
    const reply = soulDraft('agent: scout', '# Scout\n\nSharper.');
    const first = render(<Harness reply={reply} onApply={onApply} onReview={vi.fn()} />);
    await waitFor(() => expect(readSoul).toHaveBeenCalledTimes(1));
    first.unmount();
    readSoul.mockImplementation(async () => ({ success: true, text: 'edited', hash: 'hash-edited', missing: false, legacyRules: false }));
    render(<Harness reply={reply} onApply={onApply} onReview={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(onApply).toHaveBeenCalled());
    expect(onApply).toHaveBeenCalledWith({ slug: 'scout', soul: '# Scout\n\nSharper.', baseHash: 'hash-scout' });
  });

  it('no card without the owner handlers', async () => {
    render(<Harness reply={soulDraft(null)} />);
    expect(await screen.findByText(/```soul-draft/)).toBeTruthy();
    expect(screen.queryByText(/New soul for/)).toBeNull();
  });
});
