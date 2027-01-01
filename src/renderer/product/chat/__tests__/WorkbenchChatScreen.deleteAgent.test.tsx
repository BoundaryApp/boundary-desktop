import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { refreshAssistantStackStatus } from '../../assistantStack';
import { setRunningTurnsForTests } from '../runningTurns';
import {
  agentsChanged,
  deleteAgent,
  listAgents,
  listChannels,
  listProjects,
  listThreads,
  renderScreen,
  selectProject,
  setUpScreen,
  tearDownScreen,
} from './workbenchChatScreenHarness';

vi.mock('../HermesChatRuntimeProvider', () => import('./workbenchChatScreenMocks'));
vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'));

const stackStatus = vi.fn();
stubElectronAPI({ assistantStack: { getStatus: () => stackStatus() } });

const agent = (slug: string, displayName: string, builtIn = false) => ({
  slug,
  displayName,
  handle: displayName,
  role: 'Researcher',
  builtIn,
  createdAt: '2026-09-22T00:00:00.000Z',
});
const main = agent('assistant', 'Hermes', true);
const orchestrator = agent('orchestrator', 'Orchestrator');
const ana = agent('ana', 'Ana');
const at = new Date().toISOString();
const channel = (id: string, memberSlugs: string[]): ChannelRecord => ({
  id,
  slug: id,
  title: id,
  sessionId: `s-${id}`,
  memberSlugs,
  createdAt: at,
  updatedAt: at,
  projectId: null,
});
const project = (id: string, name: string) => ({
  id,
  name,
  hostPath: `/Users/ada/${name}`,
  containerPath: `/opt/projects/${id}`,
  slug: id,
  kind: 'host-folder',
  createdAt: at,
  updatedAt: at,
});
const threads: HermesChatThreadSummary[] = [
  { id: 't-plan', title: 'Plan the launch', agentSlug: 'assistant', kind: 'hermes', projectId: 'p1', updatedAt: at },
  { id: 't-ana', title: 'Ana', agentSlug: 'ana', kind: 'dm', agentScope: null, updatedAt: at },
  { id: 't-ana-p1', title: 'Ana', agentSlug: 'ana', kind: 'dm', agentScope: 'p1', projectId: 'p1', updatedAt: at },
];
const withAna = {
  success: true,
  agents: [main, orchestrator, ana],
  standingDmByAgent: { ana: 't-ana' },
  projectThreadsByAgent: { ana: { p1: 't-ana-p1' } },
  orchestratorSlug: 'orchestrator',
  deletedAgents: [] as unknown[],
};
const withoutAna = {
  ...withAna,
  agents: [main, orchestrator],
  standingDmByAgent: {},
  projectThreadsByAgent: {},
  deletedAgents: [{ slug: 'ana', displayName: 'Ana', handle: 'Ana', deletedAt: at }],
};
/** What main answers once Ana is deleted. */
const deletedInMain = () => {
  listAgents.mockResolvedValue(withoutAna);
  listThreads.mockResolvedValue({ success: true, threads: [threads[0]] });
};

const panel = () => screen.getByRole('complementary', { name: 'Details' });
const details = async (name: string) =>
  fireEvent.click(await within(panel()).findByRole('button', { name: `Details for ${name}` }));
const button = () => within(panel()).queryByRole('button', { name: 'Delete agent…' });
const openSheet = async () => {
  await details('Ana');
  fireEvent.click(button()!);
  return screen.getByRole('dialog', { name: 'Delete Ana' });
};
const confirm = (sheet: HTMLElement) =>
  within(sheet).getByRole('button', { name: /^Delete agent$|^Deleting…$/ }) as HTMLButtonElement;

describe('deleting an agent', () => {
  beforeEach(async () => {
    setUpScreen();
    setRunningTurnsForTests([]);
    listAgents.mockResolvedValue(withAna);
    listThreads.mockResolvedValue({ success: true, threads });
    stackStatus.mockResolvedValue({ ready: true });
    await refreshAssistantStackStatus();
  });
  afterEach(tearDownScreen);

  it('is offered for an agent the owner made, in a project and at Home', async () => {
    await renderScreen();
    await details('Ana');
    expect(button()).toBeTruthy();
  });

  it('is offered at Home', async () => {
    listProjects.mockResolvedValue({ success: true, activeId: null, projects: [] });
    await renderScreen();
    await details('Ana');
    expect(button()).toBeTruthy();
  });

  it.each(['Hermes', 'Orchestrator'])('is not offered for %s', async (name) => {
    await renderScreen();
    await details(name);
    expect(within(panel()).getByRole('button', { name: 'Message' })).toBeTruthy();
    expect(button()).toBeNull();
  });

  it('says what goes, and nothing about channels or projects when she is in none', async () => {
    listProjects.mockResolvedValue({ success: true, activeId: null, projects: [] });
    await renderScreen();
    const sheet = await openSheet();
    expect(sheet.textContent).toContain(
      'Ana’s conversations, memory, skills, scheduled jobs and saved sign-ins are deleted. This can’t be undone.'
    );
    expect(sheet.textContent).not.toContain('leaves');
    expect(sheet.textContent).not.toContain('A reply in progress');
  });

  it.each([
    ['one channel and two projects', 1, 2, 'Ana leaves 1 channel and 2 projects. What Ana wrote in channels stays.'],
    ['channels only', 2, 0, 'Ana leaves 2 channels. What Ana wrote in channels stays.'],
    ['a project only', 0, 1, 'Ana leaves 1 project.'],
  ])('counts %s', async (_name, channels, projects, text) => {
    listChannels.mockResolvedValue({
      success: true,
      channels: [
        ...Array.from({ length: channels }, (_, i) => channel(`with-ana-${i}`, ['ana'])),
        channel('others', ['assistant']),
      ],
      lastOpened: null,
    });
    listProjects.mockResolvedValue({
      success: true,
      activeId: null,
      projects: Array.from({ length: projects }, (_, i) => project(`p${i + 1}`, `Project ${i + 1}`)),
    });
    await renderScreen();
    const sheet = await openSheet();
    expect(within(sheet).getByText(text)).toBeTruthy();
  });

  it.each([
    ['her own', { sessionIds: ['t-ana'], agentSlug: 'ana' }, true],
    ['one in a channel she is in', { sessionIds: ['s-hers'], agentSlug: null }, true],
    ['one in another channel', { sessionIds: ['s-others'], agentSlug: null }, false],
  ])('names a reply in progress: %s', async (_name, turn, shown) => {
    listChannels.mockResolvedValue({
      success: true,
      channels: [channel('hers', ['ana']), channel('others', ['assistant'])],
      lastOpened: null,
    });
    setRunningTurnsForTests([{ requestId: 'r1', startedAt: at, ...turn }]);
    await renderScreen();
    const sheet = await openSheet();
    expect(sheet.textContent?.includes('A reply in progress will be stopped.')).toBe(shown);
  });

  it('needs the agent stack running', async () => {
    stackStatus.mockResolvedValue({ ready: false });
    await refreshAssistantStackStatus();
    await renderScreen();
    const sheet = await openSheet();
    expect(within(sheet).getByText('The agent stack has to be running.')).toBeTruthy();
    expect(confirm(sheet).disabled).toBe(true);
    stackStatus.mockResolvedValue({ ready: true });
    await act(() => refreshAssistantStackStatus());
    expect(confirm(sheet).disabled).toBe(false);
  });

  it('stays open and busy while deleting, shows a failure, and can be tried again', async () => {
    let answer = (_: unknown) => {};
    deleteAgent.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await renderScreen();
    const sheet = await openSheet();
    fireEvent.click(confirm(sheet));
    expect(confirm(sheet).disabled).toBe(true);
    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Delete Ana' })).toBeTruthy();

    answer({ success: false, error: 'Hermes couldn’t delete this agent. Try again.' });
    expect(await within(sheet).findByText('Hermes couldn’t delete this agent. Try again.')).toBeTruthy();

    deleteAgent.mockImplementationOnce(async () => {
      deletedInMain();
      return { success: true };
    });
    fireEvent.click(confirm(sheet));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deleteAgent.mock.calls).toEqual([[{ slug: 'ana' }], [{ slug: 'ana' }]]);
  });

  /** Opens Ana's project thread from her details, which stay open. */
  const openHerThread = async () => {
    await renderScreen();
    await details('Ana');
    fireEvent.click(within(panel()).getByRole('button', { name: 'Message' }));
    expect((await screen.findByTestId('thread-session')).textContent).toBe('session:t-ana-p1');
  };
  const atHome = async () => {
    await waitFor(() => expect(screen.queryByTestId('thread-session')).toBeNull());
    expect(selectProject).toHaveBeenLastCalledWith({ projectId: null });
    expect(within(panel()).getByRole('group', { name: 'Agents' })).toBeTruthy();
    expect(within(panel()).queryByRole('button', { name: 'Details for Ana' })).toBeNull();
  };

  it('goes Home from her conversation and closes her details', async () => {
    await openHerThread();
    fireEvent.click(button()!);
    deleteAgent.mockImplementationOnce(async () => {
      deletedInMain();
      return { success: true };
    });
    fireEvent.click(confirm(screen.getByRole('dialog', { name: 'Delete Ana' })));
    await atHome();
  });

  it('does the same, sheet included, when another window deleted her', async () => {
    await openHerThread();
    fireEvent.click(button()!);
    deletedInMain();
    act(() => agentsChanged.forEach((changed) => changed()));
    await atHome();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deleteAgent).not.toHaveBeenCalled();
  });

  it('leaves another conversation open', async () => {
    await renderScreen();
    expect((await screen.findByTestId('thread-session')).textContent).toBe('session:t-plan');
    deletedInMain();
    act(() => agentsChanged.forEach((changed) => changed()));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Details for Ana' })).toBeNull());
    expect(screen.getByTestId('thread-session').textContent).toBe('session:t-plan');
  });

  it('opens an agent made again under a deleted one’s name', async () => {
    listAgents.mockResolvedValue({ ...withAna, deletedAgents: withoutAna.deletedAgents });
    await openHerThread();
    expect(screen.getByTestId('thread-session').textContent).toBe('session:t-ana-p1');
  });
});
