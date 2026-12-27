import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import type { ProjectAgentMembership } from '../../../../shared/projectAgents';
import { openMenu } from '../../../__tests__/openMenu';
import {
  addAgentToProject,
  listAgents,
  listChannels,
  removeAgentFromProject,
  renderScreen,
  setUpScreen,
  tearDownScreen,
} from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));

const agent = (slug: string, displayName: string, role: string, builtIn = false) => ({
  slug,
  displayName,
  handle: displayName,
  role,
  builtIn,
  createdAt: '2026-09-22T00:00:00.000Z',
});
const AGENTS = [
  agent('assistant', 'Hermes', 'Default agent on this machine.', true),
  agent('ana', 'Ana', 'Researcher'),
  agent('theo', 'Theo', 'Editor'),
];
const launch: ChannelRecord = {
  id: 'ch1',
  slug: 'launch',
  title: 'launch',
  sessionId: 's-launch',
  memberSlugs: ['assistant', 'ana', 'theo'],
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: '2026-09-23T00:00:00.000Z',
  projectId: 'p1',
};
// Theo was made after membership began, so Job Search (older) doesn't have him.
const membership = (byProject: Record<string, string[]> = {}): ProjectAgentMembership => ({
  since: '2026-12-01T00:00:00.000Z',
  byProject,
  newAgents: ['theo'],
});

const agentsGroup = () => screen.getByRole('group', { name: 'Agents' });
const agentNames = () =>
  Array.from(agentsGroup().querySelectorAll('.wb-dm-copy .name')).map((n) => n.textContent);
const subOf = (name: string) =>
  within(agentsGroup()).getByText(name).closest('.wb-dm-copy')?.querySelector('.sub')?.textContent;

describe('Agents added to projects (quiet start phase 8)', () => {
  beforeEach(() => {
    setUpScreen();
    listAgents.mockResolvedValue({
      success: true,
      agents: AGENTS,
      standingDmByAgent: { ana: 't-ana', theo: 't-theo' },
      projectAgents: membership(),
    });
    listChannels.mockResolvedValue({ success: true, channels: [launch], lastOpened: null });
  });
  afterEach(tearDownScreen);

  it('adds an agent from Add an agent…, says what it can now reach, and removes it again', async () => {
    addAgentToProject.mockResolvedValue({ success: true, projectAgents: membership({ p1: ['ana', 'theo'] }) });
    removeAgentFromProject.mockResolvedValue({ success: true, projectAgents: membership({ p1: ['ana'] }) });
    await renderScreen();

    // Criterion 1: only the project's agents, the others behind Add an agent… with their count.
    expect(agentNames()).toEqual(['Hermes', 'Ana']);
    expect(subOf('Hermes')).toBe('Main agent · in every project');
    const add = within(agentsGroup()).getByRole('button', { name: /Add an agent…/ });
    expect(add.textContent).toContain('1 more');

    // Criterion 2: the menu says what Theo would get here.
    openMenu(add);
    const menu = await screen.findByRole('menu', { name: 'Add to Job Search' });
    const theo = within(menu).getByRole('menuitem', { name: /Theo/ });
    await waitFor(() =>
      expect(theo.textContent).toContain('Editor. Would get Job Search (can edit) and #launch.')
    );

    // Criterion 3: adding shows what Theo can now reach; main records the crossing.
    fireEvent.click(theo);
    await waitFor(() => expect(agentNames()).toEqual(['Hermes', 'Ana', 'Theo']));
    expect(addAgentToProject).toHaveBeenCalledWith({
      projectId: 'p1',
      agentSlug: 'theo',
      folders: [{ id: 'project', name: 'Job Search', access: 'edit' }],
    });
    const note = within(agentsGroup()).getByRole('status');
    expect(note.textContent).toBe(
      'Theo is in Job Search. Theo can now edit Job Search and be @-mentioned in #launch. This is recorded as a crossing for Job Search.'
    );
    expect(within(agentsGroup()).getByRole('button', { name: /Add an agent…/ }).textContent).not.toContain('more');

    // Criterion 5: the main agent has no Remove; Remove in Theo's details takes Theo out of this
    // project and goes back to the list (quiet start phase 7).
    fireEvent.click(screen.getByRole('button', { name: 'Details for Hermes' }));
    expect(screen.queryByRole('button', { name: /^Remove from/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "‹ Who's here" }));
    fireEvent.click(screen.getByRole('button', { name: 'Details for Theo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove from Job Search' }));
    await waitFor(() => expect(agentNames()).toEqual(['Hermes', 'Ana']));
    expect(removeAgentFromProject).toHaveBeenCalledWith({ projectId: 'p1', agentSlug: 'theo' });
    expect(screen.getByText('Theo is no longer in Job Search.')).toBeTruthy();
  });

  it('lists every agent at Home with the projects it is in', async () => {
    await renderScreen();
    // The house button in the scope header goes to Home.
    fireEvent.click(within(document.querySelector('.wb-scope-head') as HTMLElement).getByRole('button', { name: 'Home' }));
    await waitFor(() => expect(agentNames()).toEqual(['Hermes', 'Ana', 'Theo']));

    expect(subOf('Hermes')).toBe('Main agent');
    expect(subOf('Ana')).toBe('Researcher · also in Job Search');
    expect(subOf('Theo')).toBe('Editor');
    expect(within(agentsGroup()).queryByRole('button', { name: /Add an agent…/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  });
});
