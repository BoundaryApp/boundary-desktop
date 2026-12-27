import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type { WritingVoiceView } from '../../../../shared/types/writingVoices';
import { RightInspector } from '../RightInspector';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';

const getAgentSoul = vi.fn();
const setWritingVoices = vi.fn();

const plainVoice: WritingVoiceView = {
  id: 'plain',
  name: 'Plain',
  status: 'ready',
  pieces: 1,
  words: 1,
  createdAt: '',
  calibratedAt: null,
  sampleHash: '',
  style: null,
  samplesChanged: false,
  step: null,
};

stubElectronAPI({
  agents: {
    getSoul: (...args: unknown[]) => getAgentSoul(...args),
    revealSoul: vi.fn(),
    setWritingVoices: (...args: unknown[]) => setWritingVoices(...args),
  },
  writingVoices: {
    list: vi.fn().mockResolvedValue({ success: true, voices: [plainVoice] }),
    onProgress: () => (): void => undefined,
  },
});

const designer: AgentProfile = {
  slug: 'designer',
  displayName: 'UI/UX Designer',
  handle: 'designer',
  role: 'Own UX and visual design.',
  builtIn: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};


function renderAgent(
  agent: AgentProfile,
  onEditSoul?: (agent: AgentProfile) => void,
  extra: { scopes?: string[]; onMessage?: () => void; onRemove?: () => void; scopeName?: string } = {}
) {
  return render(
    <RightInspector
      whosHere={<p>Who is here</p>}
      details={{
        kind: 'agent',
        agent,
        scopes: extra.scopes ?? ['Home'],
        onMessage: extra.onMessage ?? (() => undefined),
        onRemove: extra.onRemove,
        scopeName: extra.scopeName ?? 'Home',
      }}
      onBack={() => undefined}
      agents={[agent]}
      onAddToChannel={() => undefined}
      onEditSoul={onEditSoul}
    />
  );
}

describe('RightInspector', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows Who's here with no tab strip, and details in its place with ‹ Who's here (ADR 0084 §4)", () => {
    getAgentSoul.mockResolvedValue({ success: true, excerpt: '', canOpen: false });
    const onBack = vi.fn();
    const props = {
      whosHere: <p>Who is here</p>,
      onBack,
      agents: [designer],
      onAddToChannel: (): void => undefined,
    };
    const { rerender } = render(<RightInspector {...props} details={null} />);
    expect(screen.getByRole('heading', { name: "Who's here" })).toBeTruthy();
    expect(screen.getByText('Who is here')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Inspector' })).toBeNull();

    rerender(
      <RightInspector
        {...props}
        details={{ kind: 'agent', agent: designer, scopes: ['Home'], onMessage: () => undefined, scopeName: 'Home' }}
      />
    );
    expect(screen.queryByText('Who is here')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "‹ Who's here" }));
    expect(onBack).toHaveBeenCalled();
  });

  it('agent details list the scopes the agent is in, with Message and Remove from this project', () => {
    getAgentSoul.mockResolvedValue({ success: true, excerpt: '', canOpen: false });
    const onMessage = vi.fn();
    const onRemove = vi.fn();
    renderAgent(designer, undefined, { scopes: ['Home', 'site'], onMessage, onRemove, scopeName: 'site' });
    const scopes = screen.getByLabelText('UI/UX Designer is in');
    expect(Array.from(scopes.children).map((c) => c.textContent)).toEqual(['Home', 'site']);
    expect(screen.queryByText(/Private memory/)).toBeNull();
    // Memory is shared across the agent's scopes (quiet start decision 20).
    expect(screen.getByText(/memory is shared across these/).textContent).toBe(
      'UI/UX Designer’s memory is shared across these, so something said in one can come up in another.'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Message' }));
    expect(onMessage).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove from site' }));
    expect(onRemove).toHaveBeenCalled();
  });

  it('shows the role once, without a Soul excerpt that repeats it', async () => {
    getAgentSoul.mockResolvedValue({
      success: true,
      excerpt: 'Own UX and visual design.',
      canOpen: true,
    });

    renderAgent(designer);

    expect(screen.getAllByText('Own UX and visual design.')).toHaveLength(1);
    expect(screen.queryByText('Soul')).toBeNull();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Open SOUL.md' })).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it("shows the built-in agent's soul excerpt and lets it open the file", async () => {
    getAgentSoul.mockResolvedValue({
      success: true,
      excerpt: 'Keeps the house and answers plainly.',
      canOpen: true,
    });

    renderAgent({ ...designer, slug: 'assistant', builtIn: true, role: 'Default agent on this machine.' });

    expect(await screen.findByText('Keeps the house and answers plainly.')).toBeTruthy();
    expect(screen.getByText('Soul')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open SOUL.md' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('Edit soul shows for the built-in and created agents (ADR 0075 §4)', async () => {
    getAgentSoul.mockResolvedValue({ success: true, excerpt: null, canOpen: false });
    const onEditSoul = vi.fn();
    const builtin = { ...designer, slug: 'assistant', builtIn: true };
    const { unmount } = renderAgent(builtin, onEditSoul);
    fireEvent.click(screen.getByRole('button', { name: 'Edit soul' }));
    expect(onEditSoul).toHaveBeenLastCalledWith(builtin);
    unmount();
    renderAgent(designer, onEditSoul);
    fireEvent.click(screen.getByRole('button', { name: 'Edit soul' }));
    expect(onEditSoul).toHaveBeenLastCalledWith(designer);
  });

  it('leaves out an excerpt that is the start of a long role', async () => {
    const role = 'A long role. '.repeat(40).trim();
    getAgentSoul.mockResolvedValue({ success: true, excerpt: `${role.slice(0, 270)}…`, canOpen: false });

    renderAgent({ ...designer, role });
    await waitFor(() => expect(getAgentSoul).toHaveBeenCalled());

    expect(screen.getAllByText(/^A long role\./)).toHaveLength(1);
    expect(screen.queryByText('Soul')).toBeNull();
  });

  it('clamps a role longer than four lines behind Show more', async () => {
    getAgentSoul.mockResolvedValue({ success: true, excerpt: null, canOpen: false });
    // The test DOM has no layout or line height, so the 20px fallback applies: report ten lines.
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200);

    renderAgent({ ...designer, role: 'A long role. '.repeat(40).trim() });
    await waitFor(() => expect(getAgentSoul).toHaveBeenCalled());

    const role = screen.getByText(/^A long role\./);
    expect(role.className).toBe('is-clamped');
    const more = screen.getByRole('button', { name: 'Show more' });
    expect(more.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(more);
    expect(role.className).toBe('');
    expect(screen.getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe(
      'true'
    );
  });

  it("shows a personality's writing voices by name", async () => {
    getAgentSoul.mockResolvedValue({ success: true, canOpen: false });
    renderAgent({ ...designer, chatRepliesVoiceId: 'plain', draftsVoiceId: null });
    expect(await screen.findByText('Plain')).toBeTruthy();
    expect(screen.getByText('Chat replies')).toBeTruthy();
    expect(screen.getByText('No voice')).toBeTruthy();
    expect(screen.queryByLabelText('Chat replies')).toBeNull();
  });

  it("sets the built-in agent's writing voices from the inspector", async () => {
    getAgentSoul.mockResolvedValue({ success: true, canOpen: false });
    setWritingVoices.mockResolvedValue({ success: true, agent: {} });
    renderAgent({ ...designer, slug: 'assistant', builtIn: true });
    await screen.findAllByRole('option', { name: 'Plain' });
    fireEvent.change(screen.getByLabelText('Drafts'), { target: { value: 'plain' } });
    await waitFor(() =>
      expect(setWritingVoices).toHaveBeenCalledWith('assistant', { chatRepliesVoiceId: null, draftsVoiceId: 'plain' })
    );
  });
});
