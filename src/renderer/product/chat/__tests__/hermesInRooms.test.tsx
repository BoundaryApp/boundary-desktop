import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { openMenu } from '../../../__tests__/openMenu';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';

stubElectronAPI({
  agents: { getSoul: vi.fn().mockResolvedValue({ success: true }), revealSoul: vi.fn() },
});

vi.mock('../ProjectSourcesRail', () => ({ ProjectSourcesRail: (): null => null }));

import { ChannelCreateSheet } from '../ChannelSheets';
import { RightInspector } from '../RightInspector';
import { AgentRosterSheet } from '../AgentSheets';

const hermes: AgentProfile = {
  slug: 'assistant',
  displayName: 'Hermes',
  handle: 'Hermes',
  role: 'Default agent on this machine.',
  builtIn: true,
  createdAt: '1970-01-01T00:00:00.000Z',
};
const ana: AgentProfile = {
  slug: 'ana',
  displayName: 'Ana',
  handle: 'Ana',
  role: 'Researcher',
  builtIn: false,
  createdAt: '2026-09-22T00:00:00.000Z',
};
const ben: AgentProfile = { ...ana, slug: 'ben', displayName: 'Ben', handle: 'Ben', role: 'Editor' };
const room: ChannelRecord = {
  id: 'ch1',
  slug: 'research',
  title: 'research',
  sessionId: 's-room',
  memberSlugs: ['assistant', 'ana'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('Hermes in channels (ADR 0023 §9)', () => {
  afterEach(() => cleanup());

  it('starts a new channel with Hermes checked, first, and lets you uncheck it', () => {
    const onCreate = vi.fn();
    render(
      <ChannelCreateSheet open agents={[ana, hermes]} onCancel={() => undefined} onCreate={onCreate} />
    );
    const picks = screen.getAllByRole('button', { pressed: undefined }).filter((b) =>
      b.hasAttribute('aria-pressed')
    );
    expect(picks.map((b) => b.textContent)).toEqual(['Hermes', 'Ana']);
    expect(picks[0].getAttribute('aria-pressed')).toBe('true');
    expect(picks[1].getAttribute('aria-pressed')).toBe('false');

    fireEvent.change(screen.getByPlaceholderText('launch-prep'), { target: { value: 'Launch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create channel' }));
    expect(onCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ memberSlugs: ['assistant'] })
    );

    fireEvent.click(picks[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Create channel' }));
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({ memberSlugs: [] }));
  });

  const channelDetails = (channel: ChannelRecord, agents: AgentProfile[], extra: Partial<React.ComponentProps<typeof RightInspector>> = {}) =>
    render(
      <RightInspector
        whosHere={null}
        details={{ kind: 'channel', channel, waiting: [] }}
        onBack={() => undefined}
        agents={agents}
        onAddToChannel={() => undefined}
        onAddMember={() => undefined}
        onRemoveMember={() => undefined}
        {...extra}
      />
    );

  it('adds and removes members, Hermes included, from channel details', async () => {
    const onAddMember = vi.fn();
    const onRemoveMember = vi.fn();
    channelDetails(room, [hermes, ana, ben], { onAddMember, onRemoveMember });
    expect(screen.getByText('Default agent')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Hermes from #research' }));
    expect(onRemoveMember).toHaveBeenCalledWith('ch1', 'assistant');

    openMenu(screen.getByRole('button', { name: 'Add a member…' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByText('Ana')).toBeNull();
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Ben/ }));
    expect(onAddMember).toHaveBeenCalledWith('ch1', 'ben');
  });

  it('offers Hermes for a room it is not in', async () => {
    channelDetails({ ...room, memberSlugs: ['ana'] }, [ana, hermes]);
    openMenu(screen.getByRole('button', { name: 'Add a member…' }));
    expect(await screen.findByRole('menuitem', { name: /Hermes/ })).toBeTruthy();
  });

  it('channel details show what waits there, Rename and Delete, and no project link (quiet start decision 10)', () => {
    const onRenameChannel = vi.fn();
    const onDeleteChannel = vi.fn();
    render(
      <RightInspector
        whosHere={null}
        details={{
          kind: 'channel',
          channel: room,
          waiting: [
            { key: 'c1', kind: 'clarify', row: { type: 'channel', id: 'ch1' }, scope: null, who: 'Ana', line: 'Ana asked you: which logo?' },
          ],
        }}
        onBack={() => undefined}
        agents={[hermes, ana]}
        onAddToChannel={() => undefined}
        onRenameChannel={onRenameChannel}
        onDeleteChannel={onDeleteChannel}
      />
    );
    expect(within(screen.getByRole('list', { name: 'Waiting for you' })).getByText('Ana asked you: which logo?')).toBeTruthy();
    expect(screen.queryByText('Project →')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Rename…' }));
    expect(onRenameChannel).toHaveBeenCalledWith(room);
    fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    expect(onDeleteChannel).toHaveBeenCalledWith(room);
  });

  it('lets the roster add Hermes to a channel', () => {
    const onAddToChannel = vi.fn();
    render(
      <AgentRosterSheet
        open
        agents={[hermes, ana]}
        onClose={() => undefined}
        onNewAgent={() => undefined}
        onOpenDm={() => undefined}
        onAddToChannel={onAddToChannel}
      />
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Add to channel' })[0]);
    expect(onAddToChannel).toHaveBeenCalledWith('assistant');
  });
});
