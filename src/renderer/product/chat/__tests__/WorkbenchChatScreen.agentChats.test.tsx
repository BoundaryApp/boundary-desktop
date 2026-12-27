/**
 * An agent's chats on the mounted chat screen, fed by main's real chat list over a gateway that
 * answers `session.list` per profile, as Hermes does (`tui_gateway/server.py` `_profile_db`).
 */
import '../../../../main/services/__tests__/electron-mock-setup';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import { clearChatScreenSnapshot } from '../chatScreenCache';
import { listHermesChannels, setHermesLastOpened } from '../../../../main/services/assistant/hermes/hermesChannels';
import * as store from '../../../../main/services/assistant/hermes/hermesAgentStore';
import {
  listHermesChatThreads,
  resetHermesChatSessionsForTests,
} from '../../../../main/services/assistant/hermes/hermesChatSessions';
import {
  listAgents,
  listChannels,
  listThreads,
  openAgentDm,
  renderScreen,
  sessionsChanged,
  setLastOpened,
  setUpScreen,
  tearDownScreen,
} from './workbenchChatScreenHarness';

const listSessions = vi.hoisted(() => vi.fn());
vi.mock('../../../../main/services/assistant/hermes/hermesGatewaySession', () => ({
  BOUNDARY_SESSION_SOURCE: 'boundary',
  getHermesGatewaySession: () => ({ listSessions, storedSessionId: (id: string) => id }),
}));
vi.mock('../../../../main/services/assistant/hermes/hermesWebuiSync', () => ({ ensureHermesWebuiSyncToInsights: vi.fn() }));
vi.mock('../../../../main/services/assistant/hermes/hermesWebuiSessions', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listWebuiSessions: async (): Promise<HermesChatThreadSummary[]> => [],
}));
vi.mock('../HermesChatRuntimeProvider', async () => {
  const mocks = await import('./workbenchChatScreenMocks');
  return {
    HermesChatRuntimeProvider: ({ agentSlug, children }: { agentSlug: string; children: React.ReactNode }) => (
      <mocks.HermesChatRuntimeProvider>
        <p data-testid="sends-to">{agentSlug}</p>
        {children}
      </mocks.HermesChatRuntimeProvider>
    ),
  };
});
vi.mock('../WorkbenchThread', async () => {
  const mocks = await import('./workbenchChatScreenMocks');
  return {
    WorkbenchThread: (props: React.ComponentProps<typeof mocks.WorkbenchThread> & {
      branchedFrom?: { onOpenParent: () => void } | null;
    }) => (
      <>
        <mocks.WorkbenchThread {...props} />
        {props.branchedFrom ? (
          <button type="button" onClick={props.branchedFrom.onOpenParent}>
            Open the original
          </button>
        ) : null}
      </>
    ),
  };
});

const agent = (slug: string, displayName: string, builtIn = false) => ({
  slug,
  displayName,
  handle: displayName,
  role: 'Helps.',
  builtIn,
  createdAt: '2026-09-22T00:00:00.000Z',
});
const row = (id: string, title: string, day: number): HermesChatThreadSummary => ({
  id,
  title,
  source: 'boundary',
  updatedAt: `2026-12-0${day}T00:00:00.000Z`,
});

let profiles: Record<string, HermesChatThreadSummary[] | Error>;

const agentsGroup = () => screen.getByRole('group', { name: 'Agents' });
const agentRow = (name: string) => within(agentsGroup()).getByRole('button', { name: new RegExp(`^${name}`) });
const agentNames = () => Array.from(agentsGroup().querySelectorAll('.wb-dm-copy .name')).map((n) => n.textContent);
const openSession = () => screen.getByTestId('thread-session').textContent;

/** main says sessions changed; the screen reloads its lists after the debounce. */
async function listsChanged() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => {
      for (const cb of [...sessionsChanged]) cb();
      await vi.advanceTimersByTimeAsync(1000);
    });
  } finally {
    vi.useRealTimers();
  }
}

async function goHome() {
  const head = document.querySelector('.wb-scope-head') as HTMLElement;
  fireEvent.click(within(head).getByRole('button', { name: 'Home' }));
  await waitFor(() => expect(agentRow('Ana')).toBeTruthy());
}

describe("an agent's chats over main's chat list", () => {
  beforeEach(() => {
    setUpScreen();
    store.resetHermesAgentsStoreForTests();
    resetHermesChatSessionsForTests();
    profiles = {
      '': [row('t-main', 'Plan the launch', 1)],
      ana: [row('t-ana', 'Ana thread', 2), row('t-ana-side', 'Second opinion', 4)],
      ben: [row('t-ben', 'Ben thread', 3)],
    };
    listSessions.mockImplementation(async (opts?: { profile?: string }) => {
      const rows = profiles[opts?.profile ?? ''];
      if (rows instanceof Error) throw rows;
      return rows.map((r) => ({ ...r }));
    });
    store.upsertStoredAgent(agent('ana', 'Ana'));
    store.upsertStoredAgent(agent('ben', 'Ben'));
    store.setSessionAgentSlug('t-ana', 'ana');
    store.setSessionAgentSlug('t-ana-side', 'ana');
    store.setSessionAgentSlug('t-ben', 'ben');
    store.setAgentThreadId('ana', null, 't-ana');
    store.setAgentThreadId('ben', null, 't-ben');
    store.setSessionBranch('t-ana-side', {
      parentId: 't-ana',
      seededCount: 1,
      branchedAt: '2026-12-04T00:00:00.000Z',
    });
    listThreads.mockImplementation(() => listHermesChatThreads());
    // Main opens a thread the list doesn't hold.
    openAgentDm.mockImplementation(async ({ agentSlug }: { agentSlug: string }) => ({
      success: true,
      created: false,
      thread: { id: `t-${agentSlug}`, title: agentSlug, agentSlug, kind: 'dm', agentScope: null, projectId: null },
    }));
    listAgents.mockImplementation(async () => ({
      success: true,
      agents: [agent('assistant', 'Hermes', true), agent('ana', 'Ana'), agent('ben', 'Ben')],
      ...store.getAgentThreadMaps(),
    }));
  });
  afterEach(tearDownScreen);

  it('keeps side chats under their agent when another chat is open and the list refreshes', async () => {
    await renderScreen();
    await goHome();
    fireEvent.click(agentRow('Ben'));
    await waitFor(() => expect(openSession()).toBe('session:t-ben'));
    await listsChanged();
    expect(within(agentsGroup()).getByText('Second opinion')).toBeTruthy();
  });

  it("comes back to an open agent's thread after another screen", async () => {
    await renderScreen();
    await goHome();
    fireEvent.click(agentRow('Ana'));
    await waitFor(() => expect(openSession()).toBe('session:t-ana'));
    // Settings replaces the chat screen; its snapshot stays.
    cleanup();
    await renderScreen();
    expect(openSession()).toBe('session:t-ana');
  });

  it('opens the side chat that was open after a restart', async () => {
    setLastOpened.mockImplementation(async (payload) => setHermesLastOpened(payload));
    listChannels.mockImplementation(async () => listHermesChannels());
    await renderScreen();
    await goHome();
    fireEvent.click(await within(agentsGroup()).findByText('Second opinion'));
    await waitFor(() => expect(openSession()).toBe('session:t-ana-side'));
    // A restart keeps main's store and none of the window's state.
    cleanup();
    clearChatScreenSnapshot();
    await renderScreen();
    expect(openSession()).toBe('session:t-ana-side');
  });

  it('puts the agent used last first', async () => {
    await renderScreen();
    await goHome();
    expect(agentNames()).toEqual(['Hermes', 'Ben', 'Ana']);
    store.setSessionLastSentAt('t-ana', '2026-12-06T00:00:00.000Z');
    await listsChanged();
    expect(agentNames()).toEqual(['Hermes', 'Ana', 'Ben']);
  });

  it("sends to the agent whose thread is open even when the thread's row is missing", async () => {
    await renderScreen();
    await goHome();
    fireEvent.click(await within(agentsGroup()).findByText('Second opinion'));
    await waitFor(() => expect(openSession()).toBe('session:t-ana-side'));
    // The thread is past the rows Hermes lists; the side chat still names it as its original.
    profiles.ana = [row('t-ana-side', 'Second opinion', 4)];
    await listsChanged();
    fireEvent.click(screen.getByRole('button', { name: 'Open the original' }));
    await waitFor(() => expect(openSession()).toBe('session:t-ana'));
    expect(screen.getByTestId('sends-to').textContent).toBe('ana');
    expect(screen.getByTestId('thread-title').textContent).toContain('Ana');
  });
});
