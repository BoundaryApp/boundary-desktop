/**
 * When a chat in main's chat list was last used. The fake gateway lists what `listSessions` makes
 * of Hermes's rows, which carry no last-activity time (`tui_gateway/methods_session.py`
 * `_session_row_summary`), so a send in Boundary has to move a chat up by itself.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../../shared/types/hermesChat';
import * as store from '../hermesAgentStore';
import { listHermesChatThreads, resetHermesChatSessionsForTests, startHermesChatStream } from '../hermesChatSessions';
import { resetRunningTurnsForTests } from '../hermesRunningTurns';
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

const row = (id: string, startedAt: string): HermesChatThreadSummary => ({
  id,
  title: `Title of ${id}`,
  source: 'boundary',
  updatedAt: startedAt,
  createdAt: startedAt,
});

const listed = async () => (await listHermesChatThreads()).threads;
const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
const send = (sessionId: string) =>
  startHermesChatStream(sender as never, {
    requestId: `req-${sessionId}`,
    sessionId,
    messages: [{ role: 'user', content: 'hello' }],
  });

beforeEach(() => {
  resetHermesChatSessionsForTests();
  resetRunningTurnsForTests();
  resetModuleMocks(store);
  resetChatSessionFakes(f);
  f.listSessions.mockResolvedValue([row('new', '2026-12-10T00:00:00.000Z'), row('old', '2026-12-01T00:00:00.000Z')]);
  f.listWebuiSessions.mockResolvedValue([]);
  f.resumeSession.mockImplementation(async (id: string) => ({ sessionId: id, messages: [] }));
});

describe('the chat list by last use', () => {
  it('puts an old Hermes chat first once something is sent in it', async () => {
    expect((await listed()).map((t) => t.id)).toEqual(['new', 'old']);
    expect((await send('old')).success).toBe(true);
    const threads = await listed();
    expect(threads.map((t) => t.id)).toEqual(['old', 'new']);
    expect(threads[0]).toMatchObject({ kind: 'hermes', createdAt: '2026-12-01T00:00:00.000Z' });
  });

  it("dates a channel's row by the last message posted in it, even one that wakes nobody", async () => {
    store.upsertStoredChannel({
      id: 'c1',
      slug: 'launch',
      title: 'launch',
      sessionId: 'old',
      memberSlugs: ['assistant'],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      projectId: null,
    });
    expect((await send('old')).success).toBe(true);
    const threads = await listed();
    expect(threads.map((t) => t.id)).toEqual(['old', 'new']);
    expect(threads[0]).toMatchObject({ kind: 'channel', channelId: 'c1' });
  });

  it('puts a chat used in WebUI after its last send from Boundary first', async () => {
    await send('old');
    f.listWebuiSessions.mockResolvedValue([{ ...row('new', '2099-01-01T00:00:00.000Z'), source: 'webui' }]);
    expect((await listed()).map((t) => t.id)).toEqual(['new', 'old']);
  });
});
