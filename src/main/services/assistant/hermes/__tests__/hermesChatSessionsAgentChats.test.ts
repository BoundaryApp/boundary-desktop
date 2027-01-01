/**
 * An agent's chats in main's chat list. The fake gateway answers `session.list` per profile, as
 * Hermes does (`tui_gateway/server.py` `_profile_db`): with no profile it lists the default
 * profile's sessions only, and an agent's sessions live in the agent's own profile. The agent
 * records, kinds and thread maps are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../../shared/types/hermesChat';
import * as store from '../hermesAgentStore';
import {
  branchHermesChat,
  listHermesChatThreads,
  resetHermesChatSessionsForTests,
  startHermesChatStream,
} from '../hermesChatSessions';
import { holdAgent, listRunningTurns, resetRunningTurnsForTests } from '../hermesRunningTurns';
import { forgetAgentChats } from '../hermesAgentSessions';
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

const agent = (slug: string, displayName: string) => ({
  slug,
  displayName,
  handle: displayName,
  role: 'Helps.',
  builtIn: false,
  createdAt: '2026-09-22T00:00:00.000Z',
});
const row = (id: string, startedAt: string, source: string | undefined = 'boundary'): HermesChatThreadSummary => ({
  id,
  title: `Title of ${id}`,
  source,
  updatedAt: startedAt,
  createdAt: startedAt,
});

/** Hermes's stores, by profile; '' is the default one. An Error is a profile that can't be read. */
let profiles: Record<string, HermesChatThreadSummary[] | Error>;

const listed = async () => (await listHermesChatThreads()).threads;
const ids = (threads: HermesChatThreadSummary[]) => threads.map((t) => t.id).sort();
const find = (threads: HermesChatThreadSummary[], id: string) => threads.find((t) => t.id === id);

beforeEach(() => {
  resetHermesChatSessionsForTests();
  resetRunningTurnsForTests();
  resetModuleMocks(store);
  resetChatSessionFakes(f);
  profiles = {
    '': [row('main-1', '2026-12-01T00:00:00.000Z')],
    ana: [row('ana-home', '2026-12-02T00:00:00.000Z')],
    ben: [row('ben-home', '2026-12-03T00:00:00.000Z')],
  };
  f.listSessions.mockImplementation(async (opts?: { profile?: string | null }) => {
    const rows = profiles[opts?.profile ?? ''];
    if (!rows) throw new Error(`Profile '${opts?.profile}' does not exist.`);
    if (rows instanceof Error) throw rows;
    return rows.map((r) => ({ ...r }));
  });
  f.listWebuiSessions.mockResolvedValue([]);
  store.upsertStoredAgent(agent('ana', 'Ana'));
  store.upsertStoredAgent(agent('ben', 'Ben'));
  for (const slug of ['ana', 'ben']) {
    store.setSessionAgentSlug(`${slug}-home`, slug);
    store.setAgentThreadId(slug, null, `${slug}-home`);
  }
});

describe("an agent's chats in the chat list", () => {
  it("lists each agent's thread from its own profile, beside the default profile's chats", async () => {
    const threads = await listed();
    expect(ids(threads)).toEqual(['ana-home', 'ben-home', 'main-1']);
    expect(find(threads, 'ana-home')).toMatchObject({ agentSlug: 'ana', kind: 'dm', agentScope: null });
    expect(find(threads, 'main-1')).toMatchObject({ agentSlug: 'assistant', kind: 'hermes' });
  });

  it('keeps a side chat after the list refreshes', async () => {
    f.createSessionWithSeed.mockImplementation(async () => {
      (profiles.ana as HermesChatThreadSummary[]).push(row('ana-side', '2026-12-04T00:00:00.000Z'));
      return 'ana-side';
    });
    await branchHermesChat({
      parentSessionId: 'ana-home',
      agentSlug: 'ana',
      seed: [{ role: 'user', content: 'hi' }],
    });

    for (let refresh = 0; refresh < 2; refresh += 1) {
      expect(find(await listed(), 'ana-side')).toMatchObject({
        agentSlug: 'ana',
        kind: 'side',
        branch: { parentId: 'ana-home' },
      });
    }
  });

  it("gives a Boundary chat with no record to the agent whose profile holds it, not the built-in one", async () => {
    (profiles.ana as HermesChatThreadSummary[]).push(row('ana-unknown', '2026-12-04T00:00:00.000Z'));
    expect(find(await listed(), 'ana-unknown')).toMatchObject({ agentSlug: 'ana', kind: 'side' });
    expect(store.getSessionAgentSlug('ana-unknown')).toBe('ana');
  });

  it("leaves out an agent profile's sessions that aren't Boundary chats", async () => {
    (profiles.ana as HermesChatThreadSummary[]).push(
      row('ana-job', '2026-12-05T00:00:00.000Z', 'kanban'),
      row('ana-cron', '2026-12-05T00:00:00.000Z', 'cron')
    );
    expect(ids(await listed())).toEqual(['ana-home', 'ben-home', 'main-1']);
  });

  it("keeps the other chats, and the agent's last ones, when one profile can't be read", async () => {
    await listed();
    profiles.ana = new Error('session store unavailable');
    (profiles.ben as HermesChatThreadSummary[]).push(row('ben-new', '2026-12-05T00:00:00.000Z'));
    expect(ids(await listed())).toEqual(['ana-home', 'ben-home', 'ben-new', 'main-1']);
  });

  it("lists the agents' chats when the default profile can't be read", async () => {
    profiles[''] = new Error('session store unavailable');
    expect(ids(await listed())).toEqual(['ana-home', 'ben-home']);
  });

  it("doesn't wait for a profile that is slow to answer, and lists again once it has", async () => {
    vi.useFakeTimers();
    try {
      const answer = f.listSessions.getMockImplementation()!;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.listSessions.mockImplementation(async (opts?: { profile?: string | null }) => {
        if (opts?.profile === 'ana') await held;
        return answer(opts);
      });

      const first = listed();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ids(await first)).toEqual(['ben-home', 'main-1']);

      // It isn't asked again while the first question is open.
      expect(ids(await listed())).toEqual(['ben-home', 'main-1']);
      expect(f.listSessions.mock.calls.filter(([opts]) => opts?.profile === 'ana')).toHaveLength(1);

      expect(f.broadcastSessionsChanged).not.toHaveBeenCalled();
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.broadcastSessionsChanged).toHaveBeenCalledTimes(1);
      expect(ids(await listed())).toEqual(['ana-home', 'ben-home', 'main-1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('repairs no room from an agent profile', async () => {
    // Rooms run in the default profile, so a same-titled session elsewhere is not the room.
    store.upsertStoredChannel({
      id: 'c1',
      slug: 'launch',
      title: 'launch',
      sessionId: 'room-gone',
      memberSlugs: ['ana'],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      projectId: null,
    });
    (profiles.ana as HermesChatThreadSummary[]).push({
      ...row('ana-lookalike', '2026-12-05T00:00:00.000Z'),
      title: '#launch',
    });
    await listed();
    expect(store.getStoredChannel('c1')?.sessionId).toBe('room-gone');
  });
});

describe("an agent chat's activity", () => {
  const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
  const send = (sessionId: string, agentSlug: string) =>
    startHermesChatStream(sender as never, {
      requestId: `req-${sessionId}`,
      sessionId,
      agentSlug,
      messages: [{ role: 'user', content: 'hello' }],
    });

  beforeEach(() => {
    f.resumeSession.mockImplementation(async (id: string) => ({ sessionId: id, messages: [] }));
  });

  it('is its last send, since session.list says only when a chat started', async () => {
    // Ben's thread started later than Ana's, so by start time it stays first.
    expect((await listed()).map((t) => t.id)).toEqual(['ben-home', 'ana-home', 'main-1']);
    expect((await send('ana-home', 'ana')).success).toBe(true);
    const threads = await listed();
    expect(threads.map((t) => t.id)).toEqual(['ana-home', 'ben-home', 'main-1']);
    expect(find(threads, 'ana-home')?.createdAt).toBe('2026-12-02T00:00:00.000Z');
  });

  it("goes to the chat's own agent when the window took it for the built-in one", async () => {
    await send('ana-home', 'assistant');
    expect(f.resumeSession).toHaveBeenCalledWith('ana-home', expect.objectContaining({ profile: 'ana' }));
    await vi.waitFor(() => expect(f.turnLines()).not.toHaveLength(0));
    expect(f.turnLines()[0]).toMatchObject({ agent: 'ana', profile: 'ana', kind: 'dm' });
    expect(store.getSessionAgentSlug('ana-home')).toBe('ana');
  });
});

describe('an agent being deleted', () => {
  const send = (sessionId: string | undefined) =>
    startHermesChatStream({ isDestroyed: () => false, send: vi.fn() } as never, {
      requestId: 'r-held',
      sessionId,
      agentSlug: 'ana',
      messages: [{ role: 'user', content: 'hi' }],
    } as never);

  it('refuses a message until it is released', async () => {
    const release = holdAgent('ana');
    expect(await send('ana-home')).toMatchObject({ success: false, error: 'This agent is being deleted.' });
    expect(await send(undefined)).toMatchObject({ success: false, error: 'This agent is being deleted.' });
    expect(f.submitPrompt).not.toHaveBeenCalled();
    expect(listRunningTurns()).toEqual([]);
    release();
  });

  it('refuses a message whose chat was still being resolved when the delete began', async () => {
    f.resumeSession.mockResolvedValue({ sessionId: 'ana-home', messages: [] });
    let release = () => {};
    f.ensureConnected.mockImplementationOnce(async () => {
      release = holdAgent('ana');
      return {};
    });
    expect(await send('ana-home')).toMatchObject({ success: false, error: 'This agent is being deleted.' });
    expect(f.submitPrompt).not.toHaveBeenCalled();
    release();
  });

  it('leaves its chats out of a list that was already asking for them', async () => {
    await listed();
    f.listSessions.mockImplementation(async (opts?: { profile?: string | null }) => {
      if (opts?.profile === 'ana') {
        store.removeStoredAgent('ana', new Date());
        forgetAgentChats('ana');
      }
      return (profiles[opts?.profile ?? ''] as HermesChatThreadSummary[]).map((r) => ({ ...r }));
    });
    expect(ids(await listed())).toEqual(['ben-home', 'main-1']);
    expect(store.getSessionAgentSlug('ana-home')).toBeNull();
  });

  it('refuses a message from a window that hasn’t heard it is gone, and keeps no failed chat', async () => {
    store.removeStoredAgent('ana', new Date());
    expect(await send(undefined)).toMatchObject({ success: false, error: 'This agent was deleted.' });
    expect(f.submitPrompt).not.toHaveBeenCalled();
    expect(store.addFailedTurn).not.toHaveBeenCalled();
  });
});
