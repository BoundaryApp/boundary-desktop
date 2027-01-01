/**
 * Deleting an agent, against a real temporary data folder, the real agent store and the real turn
 * registry. The fake gateway's `deleteProfile` does to the folder what Hermes does (checked live
 * by deleteAgent.stack.test.ts): it removes `profiles/<name>` and leaves `profiles/.deleted/<name>`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_NAME } from '../../../../../shared/buildIdentity';
import type { AgentProfile } from '../../../../../shared/types/hermesAgentTypes';

const h = vi.hoisted(() => ({
  dataRoot: '',
  events: [] as string[],
  /** Set to hold the next file read's answer until it resolves. */
  slowRead: null as Promise<void> | null,
  broadcast: vi.fn(),
  log: vi.fn(),
  ensureConnected: vi.fn(async () => ({})),
  deleteProfile: vi.fn(),
  closeLiveSession: vi.fn(),
  createProfile: vi.fn(async () => {}),
  configureProfile: vi.fn(async () => ({ ok: true })),
  syncMacCalendarTokens: vi.fn(async () => {}),
}));

vi.mock('../../../windows', () => ({ broadcast: h.broadcast }));
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: h.log }));
vi.mock('../../../stackHost/activeStack', async () => {
  const { localStackFiles } = await import('../../../stackHost/localStackHost');
  return {
    getStackFiles: () => {
      const files = localStackFiles({ stackRoot: path.dirname(h.dataRoot), userContentRoot: () => h.dataRoot });
      const slow = h.slowRead;
      if (!slow) return files;
      h.slowRead = null;
      return {
        ...files,
        readText: async (...args: Parameters<typeof files.readText>) => {
          const text = await files.readText(...args);
          await slow;
          return text;
        },
      };
    },
  };
});
vi.mock('../../AssistantStackService', () => ({ setUpNewHermesProfile: vi.fn(async () => {}) }));
vi.mock('../../calendar/macCalendarTokens', () => ({ syncMacCalendarTokens: h.syncMacCalendarTokens }));
vi.mock('../hermesChatSessions', () => ({ dropUnlistedChat: vi.fn() }));
vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({
    ensureConnected: h.ensureConnected,
    deleteProfile: h.deleteProfile,
    closeLiveSession: h.closeLiveSession,
    createProfile: h.createProfile,
    configureProfile: h.configureProfile,
    storedSessionId: (id: string) => id,
    runtimeSessionId: (): null => null,
    on: () => () => {},
  }),
}));

import { deleteHermesAgent } from '../hermesAgentDelete';
import { createHermesAgent, listHermesAgents, updateHermesAgent } from '../hermesAgents';
import {
  getHeldSend,
  getSessionProjectId,
  keepHeldSend,
  listFailedChats,
  listStoredAgents,
  readHermesAgentStoreSnapshot,
  resetHermesAgentsStoreForTests,
  setAgentThreadId,
  setOrchestratorRecord,
  setSessionAgentSlug,
  setSessionChannelId,
  upsertStoredChannel,
} from '../hermesAgentStore';
import { agentHeld, beginRunningTurn, endRunningTurn, openTurn, resetRunningTurnsForTests } from '../hermesRunningTurns';
import { resetHermesProjectsStoreForTests, upsertStoredHermesProject } from '../hermesProjectStore';
import { JsonRpcGatewayError } from '../vendor/json-rpc-channel';
import { getCalendarAccount, saveCalendarAccount } from '../../calendar/calendarStore';

const agent = (slug: string, displayName: string): AgentProfile => ({
  slug,
  displayName,
  handle: displayName,
  role: 'Helps.',
  builtIn: false,
  createdAt: '2026-12-01T00:00:00.000Z',
});
const at = (...rel: string[]) => path.join(h.dataRoot, 'hermes', ...rel);
const registrySlugs = () =>
  (JSON.parse(fs.readFileSync(at('agents', 'registry.json'), 'utf8')) as { agents: Array<{ name: string }> }).agents.map((a) => a.name);
const storedSlugs = () => listStoredAgents().map((a) => a.slug);
const removeFolder = () => {
  fs.rmSync(at('profiles', 'ana'), { recursive: true });
  fs.mkdirSync(at('profiles', '.deleted'), { recursive: true });
  fs.writeFileSync(at('profiles', '.deleted', 'ana'), 'deleted\n');
};
/** Begins a turn that ends as soon as it is stopped, as a real one does. */
const runTurn = (requestId: string, sessionId: string, slug: string | null) => {
  const turn = openTurn(requestId, [sessionId]);
  beginRunningTurn(requestId, [sessionId], slug);
  turn.signal.addEventListener('abort', () => {
    h.events.push(`stop ${requestId}`);
    endRunningTurn(requestId, turn);
  });
  return turn;
};
const channel = (id: string, memberSlugs: string[]) =>
  upsertStoredChannel({ id, slug: id, title: id, sessionId: `s-${id}`, memberSlugs, createdAt: 'c', updatedAt: 'u' });

beforeEach(() => {
  h.dataRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agent-delete-')), 'data');
  for (const slug of ['ana', 'theo']) {
    fs.mkdirSync(at('profiles', slug), { recursive: true });
    fs.writeFileSync(at('profiles', slug, 'SOUL.md'), '# Soul\n');
  }
  fs.mkdirSync(at('agents'), { recursive: true });
  fs.writeFileSync(at('agents', 'registry.json'), JSON.stringify({ agents: [{ name: 'ana' }, { name: 'theo' }] }));
  h.events.length = 0;
  vi.clearAllMocks();
  h.ensureConnected.mockReset().mockResolvedValue({});
  h.closeLiveSession.mockReset().mockImplementation(async (id: string) => void h.events.push(`close ${id}`));
  h.deleteProfile.mockReset().mockImplementation(async (name: string) => {
    h.events.push(`delete ${name} held=${agentHeld(name)}`);
    removeFolder();
    return { code: 0 };
  });
  resetRunningTurnsForTests();
  resetHermesAgentsStoreForTests([listStoredAgents()[0], agent('ana', 'Ana'), agent('theo', 'Theo')]);
  setSessionAgentSlug('ana-dm', 'ana');
  setAgentThreadId('ana', null, 'ana-dm');
  channel('research', ['ana', 'theo']);
  channel('ops', ['theo']);
});

afterEach(() => {
  for (const dir of [at('profiles'), at('agents')]) if (fs.existsSync(dir)) fs.chmodSync(dir, 0o755);
  fs.rmSync(path.dirname(h.dataRoot), { recursive: true, force: true });
});

describe('deleteHermesAgent refuses', () => {
  it.each(['assistant', 'browser', 'api-server', 'default', 'nobody', '', '../theo'])('%j', async (slug) => {
    expect((await deleteHermesAgent({ slug })).success).toBe(false);
    expect(h.deleteProfile).not.toHaveBeenCalled();
  });

  it('the orchestrator, by its record or its name', async () => {
    resetHermesAgentsStoreForTests([listStoredAgents()[0], agent('orchestrator', 'Orchestrator'), agent('ana', 'Ana')]);
    expect((await deleteHermesAgent({ slug: 'orchestrator' })).success).toBe(false);
    setOrchestratorRecord({ slug: 'ana', kanbanEnabled: true });
    expect((await deleteHermesAgent({ slug: 'ana' })).success).toBe(false);
    expect(h.deleteProfile).not.toHaveBeenCalled();
  });
});

describe('deleteHermesAgent', () => {
  it('moves a message still waiting to a new chat with the built-in agent, in its project', async () => {
    resetHermesProjectsStoreForTests();
    upsertStoredHermesProject({ id: 'p1', name: 'Tax' } as never);
    keepHeldSend({
      requestId: 'r-held',
      storedSessionId: 'ana-dm',
      sentAt: 1,
      projectId: 'p1',
      payload: { requestId: 'r-held', sessionId: 'ana-dm', agentSlug: 'ana', messages: [{ role: 'user', content: 'hello' }] },
    });
    expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({ success: true });
    expect(getHeldSend('r-held')).toBeNull();
    const kept = Object.entries(listFailedChats());
    expect(kept.map(([, chat]) => [chat.agentSlug, chat.turns.map((t) => t.text)])).toEqual([['assistant', ['hello']]]);
    expect(getSessionProjectId(kept[0][0])).toBe('p1');
  });

  it('stops and closes the agent’s chats, deletes the profile, then its registry row and records', async () => {
    runTurn('r-dm', 'ana-dm', 'ana');
    expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({ success: true });
    expect(h.events).toEqual(['stop r-dm', 'close ana-dm', 'delete ana held=true']);
    expect(registrySlugs()).toEqual(['theo']);
    expect(storedSlugs()).toEqual(['assistant', 'theo']);
    expect((await listHermesAgents()).deletedAgents).toEqual([expect.objectContaining({ slug: 'ana', displayName: 'Ana' })]);
    expect(agentHeld('ana')).toBe(false);
    const sent = h.broadcast.mock.calls.map(([name]) => name);
    expect(sent.filter((name) => name === 'hermes-agents:changed')).toHaveLength(1);
    expect(sent.filter((name) => name === 'hermes-chat:sessions-changed')).toHaveLength(1);
  });

  it('counts a lost reply as deleted when the folder is gone', async () => {
    h.deleteProfile.mockImplementation(async () => {
      removeFolder();
      throw new Error('socket closed');
    });
    expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({ success: true });
    expect(storedSlugs()).toEqual(['assistant', 'theo']);
  });

  it('counts a non-zero exit as deleted when the folder is gone, and logs only the code', async () => {
    h.deleteProfile.mockImplementation(async () => {
      removeFolder();
      return { code: 1 };
    });
    expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({ success: true });
    expect(h.log).toHaveBeenCalledWith('agents', expect.any(String), { slug: 'ana', code: 1 });
  });

  describe('when Hermes marks the profile deleted but leaves files', () => {
    const markOnly = () => {
      fs.mkdirSync(at('profiles', '.deleted'), { recursive: true });
      fs.writeFileSync(at('profiles', '.deleted', 'ana'), 'incomplete\n');
    };

    it('runs the delete once more, which finishes it', async () => {
      h.deleteProfile.mockImplementationOnce(async () => {
        markOnly();
        throw new JsonRpcGatewayError('cli.exec: timeout', { code: 5016 });
      });
      expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({ success: true });
      expect(h.deleteProfile).toHaveBeenCalledTimes(2);
      expect(fs.existsSync(at('profiles', 'ana'))).toBe(false);
      expect(storedSlugs()).toEqual(['assistant', 'theo']);
    });

    it('fails after the second try, and can be finished later', async () => {
      h.deleteProfile.mockImplementation(async () => {
        markOnly();
        return { code: 1 };
      });
      expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({
        success: false,
        error: 'Hermes couldn’t remove all of this agent’s files. Try again.',
      });
      expect(h.deleteProfile).toHaveBeenCalledTimes(2);
      expect(storedSlugs()).toContain('ana');
      expect(registrySlugs()).toContain('ana');
      h.deleteProfile.mockImplementation(async () => {
        removeFolder();
        return { code: 0 };
      });
      expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({ success: true });
    });
  });

  it('keeps everything when the profile is still there', async () => {
    h.deleteProfile.mockResolvedValue({ code: 1 });
    const before = readHermesAgentStoreSnapshot();
    expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({
      success: false,
      error: 'Hermes couldn’t delete this agent. Try again.',
    });
    expect(readHermesAgentStoreSnapshot()).toEqual(before);
    expect(registrySlugs()).toEqual(['ana', 'theo']);
    expect(agentHeld('ana')).toBe(false);
    expect(h.deleteProfile).toHaveBeenCalledOnce();
  });

  it('treats an unreadable folder as failed', async () => {
    h.deleteProfile.mockImplementation(async () => {
      fs.chmodSync(at('profiles'), 0o000);
      return { code: 0 };
    });
    expect((await deleteHermesAgent({ slug: 'ana' })).success).toBe(false);
    expect(storedSlugs()).toContain('ana');
  });

  it('says so, and stops no reply, when Hermes can’t be reached', async () => {
    h.ensureConnected.mockRejectedValue(new Error('refused'));
    const turn = runTurn('r-dm', 'ana-dm', 'ana');
    expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({
      success: false,
      error: `${APP_NAME} can’t reach the agent stack. Start it, then try again.`,
    });
    expect(turn.signal.aborted).toBe(false);
    expect(h.deleteProfile).not.toHaveBeenCalled();
  });

  it('keeps the agent listed when the registry can’t be written, and finishes the next time', async () => {
    fs.chmodSync(at('agents'), 0o555);
    expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({
      success: false,
      error: `Hermes deleted the agent, but ${APP_NAME} couldn’t update its agent list. Try again.`,
    });
    expect(storedSlugs()).toContain('ana');
    fs.chmodSync(at('agents'), 0o755);
    // Hermes has no such profile now.
    h.deleteProfile.mockReset().mockResolvedValue({ code: 1 });
    expect(await deleteHermesAgent({ slug: 'ana' })).toEqual({ success: true });
    expect(registrySlugs()).toEqual(['theo']);
    expect(storedSlugs()).toEqual(['assistant', 'theo']);
  });

  it('stops turns in channels the agent is in, and leaves the others running', async () => {
    setSessionChannelId('s-research', 'research');
    runTurn('r-research', 's-research', null);
    const ops = runTurn('r-ops', 's-ops', null);
    const theo = runTurn('r-theo', 'theo-dm', 'theo');
    expect((await deleteHermesAgent({ slug: 'ana' })).success).toBe(true);
    expect(h.events[0]).toBe('stop r-research');
    expect([ops.signal.aborted, theo.signal.aborted]).toEqual([false, false]);
    // The channel's own session isn't the agent's to close.
    expect(h.closeLiveSession.mock.calls).toEqual([['ana-dm']]);
    expect(readHermesAgentStoreSnapshot().channels.find((c) => c.id === 'research')?.memberSlugs).toEqual(['theo']);
  });

  it('waits up to 5 s for a stopped turn to end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      openTurn('stuck', ['ana-dm']);
      const done = deleteHermesAgent({ slug: 'ana' });
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      expect(h.deleteProfile).not.toHaveBeenCalled();
      vi.advanceTimersByTime(5_000);
      expect((await done).success).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes the agent out of calendars and syncs the Mac’s tokens', async () => {
    saveCalendarAccount({
      slug: 'mac',
      name: 'Mac',
      provider: 'mac',
      url: '',
      username: '',
      password: '',
      calendars: [],
      access: { ana: 'read', theo: 'read' },
      agentTokens: { ana: 'x', theo: 'y' },
      scheduledJobs: ['ana', 'theo'],
      createdAt: 'c',
      lastCheck: null,
    } as never);
    expect((await deleteHermesAgent({ slug: 'ana' })).success).toBe(true);
    expect(getCalendarAccount('mac')).toMatchObject({
      access: { theo: 'read' },
      agentTokens: { theo: 'y' },
      scheduledJobs: ['theo'],
    });
    expect(Object.keys(getCalendarAccount('mac')!.access)).toEqual(['theo']);
    expect(h.syncMacCalendarTokens).toHaveBeenCalledOnce();
  });

  it('makes a create wait, so the new agent gets a free slug', async () => {
    let finish = () => {};
    h.deleteProfile.mockImplementation(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      removeFolder();
      return { code: 0 };
    });
    const deleting = deleteHermesAgent({ slug: 'ana' });
    const creating = createHermesAgent({ displayName: 'Ana', role: 'Helps again.' });
    await vi.waitFor(() => expect(h.deleteProfile).toHaveBeenCalled());
    expect(h.createProfile).not.toHaveBeenCalled();
    finish();
    expect((await deleting).success).toBe(true);
    expect((await creating).agent).toMatchObject({ slug: 'ana-2', displayName: 'Ana' });
  });

  it('isn’t undone by an agent list that read the registry before the delete', async () => {
    let answer = () => {};
    h.slowRead = new Promise<void>((resolve) => (answer = resolve));
    const listing = listHermesAgents();
    expect((await deleteHermesAgent({ slug: 'ana' })).success).toBe(true);
    answer();
    expect((await listing).agents.map((a) => a.slug)).toEqual(['assistant', 'theo']);
    expect(storedSlugs()).toEqual(['assistant', 'theo']);
  });

  it('isn’t undone by an edit that Hermes answered after the delete', async () => {
    let answer = (_: { ok: boolean }) => {};
    h.configureProfile.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const editing = updateHermesAgent({ slug: 'ana', displayName: 'Ana', role: 'Helps more.' });
    await vi.waitFor(() => expect(h.configureProfile).toHaveBeenCalled());
    expect((await deleteHermesAgent({ slug: 'ana' })).success).toBe(true);
    answer({ ok: true });
    expect(await editing).toMatchObject({ success: false });
    expect(storedSlugs()).toEqual(['assistant', 'theo']);
    expect(registrySlugs()).toEqual(['theo']);
  });

  describe('when the connection drops before Hermes is done', () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
    afterEach(() => void vi.useRealTimers());
    /** Runs the clock, letting each folder read answer between timers. */
    const pass = async (ms: number) => {
      for (let t = 0; t < ms; t += 2_000) {
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
        vi.advanceTimersByTime(2_000);
      }
    };

    it('waits for the folder to go', async () => {
      h.deleteProfile.mockRejectedValue(new Error('socket closed'));
      const result = deleteHermesAgent({ slug: 'ana' });
      await pass(4_000);
      expect(agentHeld('ana')).toBe(true);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      removeFolder();
      vi.advanceTimersByTime(2_000);
      expect(await result).toEqual({ success: true });
    });

    it('gives up after 30 s', async () => {
      h.deleteProfile.mockRejectedValue(new Error('socket closed'));
      const result = deleteHermesAgent({ slug: 'ana' });
      await pass(30_000);
      expect((await result).success).toBe(false);
      expect(agentHeld('ana')).toBe(false);
      expect(storedSlugs()).toContain('ana');
    });

    it('doesn’t wait when Hermes answered with an error', async () => {
      h.deleteProfile.mockRejectedValue(new JsonRpcGatewayError('no', { code: 5000 }));
      expect((await deleteHermesAgent({ slug: 'ana' })).success).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('knows an agent made again outside the app, under the same name', async () => {
    expect((await deleteHermesAgent({ slug: 'ana' })).success).toBe(true);
    fs.writeFileSync(at('agents', 'registry.json'), JSON.stringify({ agents: [{ name: 'ana', display_name: 'Ana' }] }));
    const list = await listHermesAgents();
    expect(list.agents.map((a) => a.slug)).toContain('ana');
    expect(list.deletedAgents).toEqual([]);
  });
});
