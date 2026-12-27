import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import { InspectorToggleProvider, type InspectorToggleState } from '../InspectorToggle';
import { ThreadHead, type ThreadHeadProps } from '../ThreadHead';
import { openMenu } from '../../../__tests__/openMenu';

const agents = [
  { slug: 'assistant', displayName: 'Marlow', builtIn: true },
  { slug: 'wren', displayName: 'Wren' },
] as AgentProfile[];

const channel = {
  id: 'ch1',
  slug: 'launch-prep',
  title: 'launch-prep',
  sessionId: 't-ch',
  memberSlugs: ['assistant', 'wren'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
} as ChannelRecord;

const base: ThreadHeadProps = {
  kind: 'channel',
  threadTitle: '#launch-prep',
  agent: null,
  agents,
  channel,
  startedAt: null,
  filed: false,
  branchedFrom: null,
  moveDisabledReason: null,
  dmTabs: null,
};

function renderHead(props: Partial<ThreadHeadProps>, toggle: InspectorToggleState | null) {
  return render(
    <InspectorToggleProvider value={toggle}>
      <ThreadHead {...base} {...props} />
    </InspectorToggleProvider>
  );
}

describe('ThreadHead and the inspector (ADR 0069)', () => {
  afterEach(cleanup);

  it('shows a channel’s members, and clicking them opens channel details', () => {
    const openDetails = vi.fn();
    renderHead({}, { open: false, toggle: vi.fn(), openDetails });

    fireEvent.click(screen.getByRole('button', { name: '2 members, show in details' }));

    expect(openDetails).toHaveBeenCalledWith({ kind: 'channel', channelId: 'ch1' });
  });

  it("opens a conversation's details from its title menu (ADR 0084 §4)", async () => {
    const openDetails = vi.fn();
    renderHead({}, { open: false, toggle: vi.fn(), openDetails });
    openMenu(screen.getByRole('button', { name: /#?launch-prep/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Channel details' }));
    expect(openDetails).toHaveBeenLastCalledWith({ kind: 'channel', channelId: 'ch1' });
    cleanup();

    // A DM isn't filed, so its title menu holds details alone.
    renderHead({ kind: 'dm', channel: null, agent: agents[1], threadTitle: 'Wren' }, { open: false, toggle: vi.fn(), openDetails });
    openMenu(screen.getByRole('button', { name: /Wren/ }));
    expect(await screen.findByRole('menuitem', { name: 'Wren details' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Move to project/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Wren details' }));
    expect(openDetails).toHaveBeenLastCalledWith({ kind: 'agent', slug: 'wren' });
    cleanup();

    // A chat with the main agent opens the main agent's details.
    renderHead({ kind: 'hermes', channel: null, agent: null, threadTitle: 'Plan', filed: true, onMoveProject: vi.fn() }, { open: false, toggle: vi.fn(), openDetails });
    openMenu(screen.getByRole('button', { name: /Plan/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Marlow details' }));
    expect(openDetails).toHaveBeenLastCalledWith({ kind: 'agent', slug: 'assistant' });
  });

  it('has no members button outside a channel, and no toggle without the chat screen', () => {
    renderHead({ kind: 'dm', channel: null, agent: agents[1] }, { open: true, toggle: vi.fn(), openDetails: vi.fn() });
    expect(screen.queryByRole('button', { name: /members/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Hide details' })).toBeTruthy();
    cleanup();

    renderHead({}, null);
    expect(screen.queryByRole('button', { name: /details/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /members/ })).toBeNull();
  });
});
