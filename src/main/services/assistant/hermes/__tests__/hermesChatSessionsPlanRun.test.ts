/** The chat a plan's run gets: whose it is, what it may reach, and its title. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as projects from '../hermesChatProjects';
import * as store from '../hermesAgentStore';
import { createPlanRunChat, resetHermesChatSessionsForTests } from '../hermesChatSessions';
import { resetChatSessionFakes, resetModuleMocks } from './hermesChatSessionsFixture';

const f = await vi.hoisted(async () => (await import('./hermesChatSessionsFixture')).createChatSessionFakes());

vi.mock('../../AssistantStackStore', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).assistantStackStoreMock(await importOriginal(), f)
);
vi.mock('../hermesGatewaySession', async () => (await import('./hermesChatSessionsFixture')).gatewaySessionMock(f));
vi.mock('../../../../persistDebugLog', async () => (await import('./hermesChatSessionsFixture')).persistDebugLogMock(f));
vi.mock('../hermesWebuiSync', async () => (await import('./hermesChatSessionsFixture')).webuiSyncMock());
vi.mock('../hermesAgentStore', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).agentStoreMock(await importOriginal(), f)
);
vi.mock('../sessionInference', async () => (await import('./hermesChatSessionsFixture')).sessionInferenceMock(f));
vi.mock('../hermesWebuiSessions', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).webuiSessionsMock(await importOriginal(), f)
);
vi.mock('../hermesSessionsChanged', async (importOriginal) =>
  (await import('./hermesChatSessionsFixture')).sessionsChangedMock(await importOriginal(), f)
);

vi.mock('../hermesChatProjects', async () => (await import('./hermesChatSessionsFixture')).chatProjectsMock());
vi.mock('../hermesAgents', async () => (await import('./hermesChatSessionsFixture')).agentsMock(f));

const create = (title = 'Shed day', signal = new AbortController().signal) =>
  createPlanRunChat({ planChatId: 'plan-rt', title, signal });
const titled = (...titles: string[]) =>
  f.listSessions.mockResolvedValue(titles.map((title, i) => ({ id: `c${i}`, title, updatedAt: '2026-12-01T00:00:00.000Z' })));
const sentTitle = () => f.createSessionWithSeed.mock.lastCall![0].title as string;

beforeEach(() => {
  resetHermesChatSessionsForTests();
  resetModuleMocks(store, projects);
  resetChatSessionFakes(f);
  titled();
  f.createSessionWithSeed.mockResolvedValue('run-rt');
  f.storedSessionId.mockImplementation((id: string) => (id === 'run-rt' ? 'run-stored' : id));
  f.resolveProfileForAgent.mockImplementation((slug) => (slug === 'ana' ? 'ana-profile' : null));
  store.setStoredSessionAlias('plan-rt', 'plan-stored');
});

describe('createPlanRunChat', () => {
  it('is with the plan chat’s agent, in its project and on its model', async () => {
    store.setSessionAgentSlug('plan-stored', 'ana');
    store.setSessionInference('plan-stored', { provider: 'local', modelId: 'qwen3:14b' });
    vi.mocked(projects.conversationProjectId).mockReturnValue('shed');
    expect(await create()).toBe('run-stored');
    expect(f.createSessionWithSeed).toHaveBeenCalledWith({ title: 'Shed day', profile: 'ana-profile' });
    expect(store.getSessionAgentSlug('run-stored')).toBe('ana');
    expect(store.getSessionInference('run-stored')).toEqual(store.getSessionInference('plan-stored'));
    // The project's privacy lock comes with it.
    expect(projects.setConversationProjectId).toHaveBeenCalledWith(['run-stored', 'run-rt'], 'shed');
    expect(f.broadcastSessionsChanged).toHaveBeenCalled();
  });

  it('takes a title no chat has, within Hermes’s length', async () => {
    titled('Shed day', 'Shed day (2)');
    await create();
    expect(sentTitle()).toBe('Shed day (3)');
    await create(`Shed\n day ${'x'.repeat(200)}`);
    expect(sentTitle()).toMatch(/^Shed day x+$/);
    expect(sentTitle().length).toBeLessThanOrEqual(100);
  });

  it('is created when the chats can’t be listed', async () => {
    f.listSessions.mockRejectedValue(new Error('down'));
    expect(await create()).toBe('run-stored');
    expect(sentTitle()).toBe('Shed day');
  });

  it('keeps no record of a chat whose plan was stopped meanwhile', async () => {
    const stop = new AbortController();
    f.createSessionWithSeed.mockImplementation(async () => {
      stop.abort();
      return 'run-rt';
    });
    await expect(create('Shed day', stop.signal)).rejects.toThrow();
    expect(store.getSessionAgentSlug('run-stored')).toBeNull();
    expect(f.broadcastSessionsChanged).not.toHaveBeenCalled();
  });
});
