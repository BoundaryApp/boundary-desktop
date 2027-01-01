import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_POOL_SETTINGS } from '../../../../../shared/types/confidential';
import { OAUTH_LLM_CAPABILITIES } from '../../../../../shared/llmConnectionDefaults';
import type { ProjectInferencePin } from '../../../../../shared/types/inference';
import { clearLastAppliedLlm, setLastAppliedLlm } from '../../AssistantStackStore';
import { clearOpenAiConfig, saveLlmConnection, saveLocalLlmEndpoint } from '../../../onboarding/OpenAiOnboardingStore';
import { setInferenceChainConfidential } from '../../../inference/inferenceChainService';
import type { ChainRouterOptions, RouterChain } from '../../../inference/router/chainRouter';
import { setConversationProjectId } from '../hermesChatProjects';
import { resetHermesProjectsStoreForTests, upsertStoredHermesProject } from '../hermesProjectStore';
import {
  getSessionCrossings,
  listSessionInferenceMarks,
  resetHermesAgentsStoreForTests,
  setSessionBranch,
  setSessionInference,
  setStoredSessionAlias,
} from '../hermesAgentStore';
import { beginRunningTurn, endRunningTurn, resetRunningTurnsForTests } from '../hermesRunningTurns';
import { holdLineForApply, resetWorkloadSchedulerForTests, type TurnPlace } from '../workloadScheduler';
import type { RepliesAtOnce } from '../../../../../shared/types/hermesChat';
import { checkInference as send, takePlace } from './checkInference';

// Sends, chats, projects and the router's service are the real ones, so these tests read the
// chain a request would get. Only the router's socket and the stack's apply are stand-ins.

const router = vi.hoisted(() => ({ options: null as ChainRouterOptions | null }));
vi.mock('../../../inference/router/chainRouter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../inference/router/chainRouter')>()),
  startChainRouter: async (options: ChainRouterOptions) => {
    router.options = options;
    return { port: 4321, close: async (): Promise<void> => undefined };
  },
}));
vi.mock('../../../onboarding/probeSlotHealth', () => ({
  probeSlotHealth: async () => ({ success: true, health: 'reachable' }),
}));
vi.mock('../../hermesProfileLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hermesProfileLimits')>()),
  lookupModelContextLength: async () => 32_768,
}));
/** The local server's turn limit. Without one no turn is counted on it. */
let turnServer: (() => Promise<RepliesAtOnce | null>) | null = null;
vi.mock('../workloadLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workloadLimits')>()),
  localTurnServer: async (resolved?: { slot?: string }) => (resolved?.slot === 'local' && turnServer ? turnServer() : null),
}));
const applyLlmConnectionToHermes = vi.fn();
vi.mock('../../AssistantStackService', () => ({
  applyLlmConnectionToHermes: (...args: unknown[]) => applyLlmConnectionToHermes(...args),
  settleHermesApply: async (): Promise<void> => undefined,
}));

const service = await import('../../../inference/inferenceRouterService');
const {
  ensureResolvedInferenceReady,
  noteFallbackServed,
  noteWordsCrossing,
  routerKeyFor,
} = await import('../sessionInference');

const LOCAL = 'local:qwen3:14b';
const CLOUD = 'openrouter:';
const appliedLocal = {
  slot: 'local' as const,
  endpointUrl: 'http://127.0.0.1:11434/v1',
  modelId: 'qwen3:14b',
  contextLength: 32_768,
  routed: true,
  appliedAt: '2026-12-30T00:00:00.000Z',
};

/** The entries a request carrying `key` could be sent to now. */
const reaches = (key: string | null): string[] => Object.keys(router.options!.getChain(key)?.upstreams ?? {});
const project = (id: string, inference: ProjectInferencePin) =>
  upsertStoredHermesProject({ id, name: id, slug: id, inference } as never);
const branchOf = (parentId: string) => ({ parentId, parentTitle: 'Parent', seededCount: 1, branchedAt: '2026-12-30T00:00:00.000Z' });
const lone = (chat: string) => setSessionInference(chat, { provider: 'local', modelId: 'qwen3:14b', fallbacks: [] });
const withCloud = (chat: string) =>
  setSessionInference(chat, { provider: 'local', modelId: 'qwen3:14b', fallbacks: [{ slot: 'openrouter' }] });

beforeEach(async () => {
  clearOpenAiConfig();
  resetHermesAgentsStoreForTests();
  resetHermesProjectsStoreForTests();
  resetRunningTurnsForTests();
  resetWorkloadSchedulerForTests();
  turnServer = null;
  clearLastAppliedLlm();
  await saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: 'http://127.0.0.1:11434/v1/', modelId: 'qwen3:14b' });
  await saveLlmConnection({
    endpointUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-key',
    modelId: 'anthropic/claude-sonnet-4',
    provider: 'openrouter',
    capabilities: OAUTH_LLM_CAPABILITIES,
  });
  applyLlmConnectionToHermes.mockReset();
  applyLlmConnectionToHermes.mockImplementation(async (connection: { plan?: { chain?: RouterChain } }) => {
    service.setInferenceRouterChain(connection.plan?.chain ?? null);
    return { success: true };
  });
  await service.ensureInferenceRouter();
  service.noteInferenceRouterPushed(4321);
  setLastAppliedLlm(appliedLocal);
  project('p1', { mode: 'local', modelId: 'qwen3:14b', privacyLocalOnly: true });
  setConversationProjectId(['private-chat'], 'p1');
});

afterEach(async () => {
  vi.useRealTimers();
  setInferenceChainConfidential(null);
  await service.stopInferenceRouter();
});

describe('a chain per chat', () => {
  it('keeps each chat on its own chain while both run', async () => {
    lone('a');
    withCloud('b');
    expect((await send('a')).ok).toBe(true);
    beginRunningTurn('req-a', ['a'], null);
    expect((await send('b')).ok).toBe(true);
    beginRunningTurn('req-b', ['b'], null);
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    expect(reaches('a')).toEqual([LOCAL]);
    expect(reaches('b')).toEqual([LOCAL, CLOUD]);
    expect(reaches('someone-else')).toEqual([LOCAL, CLOUD]);
  });

  it('keeps it for a send that applied its model too', async () => {
    clearLastAppliedLlm();
    lone('a');
    expect((await send('a')).ok).toBe(true);
    expect(applyLlmConnectionToHermes).toHaveBeenCalledOnce();
    setLastAppliedLlm(appliedLocal);
    withCloud('b');
    expect((await send('b')).ok).toBe(true);
    expect(reaches('a')).toEqual([LOCAL]);
  });

  it('registers nothing for a send whose apply failed', async () => {
    clearLastAppliedLlm();
    applyLlmConnectionToHermes.mockResolvedValue({ success: false, error: 'no' });
    expect((await send('a')).ok).toBe(false);
    expect(service.sessionRouterChain('a')).toBeNull();
  });

  it('replaces it when the chat goes to one cloud model', async () => {
    withCloud('a');
    await send('a');
    setSessionInference('a', { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', fallbacks: [] });
    expect((await send('a')).ok).toBe(true);
    expect(reaches('a')).toEqual(['openrouter:anthropic/claude-sonnet-4']);
  });
});

describe('the session key a chat’s requests carry', () => {
  it('is the stored id of the chat its branches come from', () => {
    setSessionBranch('child', branchOf('parent-run'));
    setSessionBranch('parent', branchOf('root'));
    setStoredSessionAlias('parent-run', 'parent');
    setStoredSessionAlias('child-run', 'child');
    setStoredSessionAlias('root-run', 'root');
    for (const id of ['child-run', 'child', 'parent-run', 'parent', 'root-run', 'root']) expect(routerKeyFor(id)).toBe('root');
    expect(routerKeyFor('unknown')).toBe('unknown');
  });

  it('ends on branches that name each other', () => {
    setSessionBranch('x', branchOf('y'));
    setSessionBranch('y', branchOf('x'));
    expect(['x', 'y']).toContain(routerKeyFor('x'));
  });
});

describe('a private chat’s requests', () => {
  it('stay on the private chain while a wider chat runs beside it, and so does the default', async () => {
    expect((await send('private-chat')).ok).toBe(true);
    beginRunningTurn('req-private', ['private-chat'], null);
    withCloud('b');
    expect((await send('b')).ok).toBe(true);
    expect(reaches('b')).toEqual([LOCAL, CLOUD]);
    expect(reaches('private-chat')).toEqual([LOCAL]);
    expect(reaches('unknown')).toEqual([LOCAL]);
    expect(reaches(null)).toEqual([LOCAL]);
  });

  it('stay there after the turn, when a wider send has changed the default', async () => {
    await send('private-chat');
    beginRunningTurn('req-private', ['private-chat'], null);
    endRunningTurn('req-private');
    withCloud('b');
    await send('b');
    expect(reaches('unknown')).toEqual([LOCAL, CLOUD]);
    expect(reaches('private-chat')).toEqual([LOCAL]);
  });

  it('get the default without its cloud models when the chat has no chain of its own', async () => {
    withCloud('b');
    await send('b');
    expect(reaches('private-chat')).toEqual([LOCAL]);
  });

  it('lose the cloud once the chat’s project turns private, though its chain was registered before', async () => {
    project('p2', { mode: 'inherit' });
    setConversationProjectId(['a', 'a-run'], 'p2');
    setStoredSessionAlias('a-run', 'a');
    withCloud('a-run');
    await send('a-run');
    beginRunningTurn('req-a', ['a-run'], null);
    expect(reaches('a')).toEqual([LOCAL, CLOUD]);
    project('p2', { mode: 'inherit', privacyLocalOnly: true });
    expect(reaches('a')).toEqual([LOCAL]);
    // A request of that turn without its key.
    expect(reaches(null)).toEqual([LOCAL]);
    endRunningTurn('req-a');
    expect(reaches('a')).toEqual([LOCAL]);
  });

  it('reach nothing when the chain had only cloud models', async () => {
    project('p2', { mode: 'inherit' });
    setConversationProjectId(['a'], 'p2');
    setSessionInference('a', { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', fallbacks: [{ slot: 'local' }] });
    expect((await send('a')).ok).toBe(true);
    project('p2', { mode: 'inherit', privacyLocalOnly: true });
    expect(reaches('a')).toEqual([]);
  });

  it('lose a pool that wasn’t planned for a private project', async () => {
    setInferenceChainConfidential({
      poolSettings: () => DEFAULT_POOL_SETTINGS,
      poolStatus: async () => ({ serves: true, servesPrivate: true, contextLength: 32_768 }),
    });
    project('p2', { mode: 'inherit' });
    setConversationProjectId(['a'], 'p2');
    setSessionInference('a', { provider: 'local', modelId: 'qwen3:14b', fallbacks: [{ slot: 'confidential', modelId: 'qwen' }] });
    await send('a');
    expect(reaches('a')).toEqual([LOCAL, 'confidential:qwen']);
    project('p2', { mode: 'inherit', privacyLocalOnly: true });
    expect(reaches('a')).toEqual([LOCAL]);
    // Sent again, the pool is planned at the project's floor and stays.
    await send('a');
    expect(reaches('a')).toEqual([LOCAL, 'confidential:qwen']);
  });

  it('aren’t widened by a branch outside the project, which sends the same key', async () => {
    setSessionBranch('branch', branchOf('private-chat'));
    withCloud('branch');
    await send('private-chat');
    beginRunningTurn('req-private', ['private-chat'], null);
    expect(await send('branch')).toMatchObject({ ok: false, error: expect.stringContaining('private project') });
    expect(reaches('private-chat')).toEqual([LOCAL]);
    lone('branch');
    expect((await send('branch')).ok).toBe(true);
  });

  describe('for ten minutes after the turn, since Hermes titles the chat and reviews its memory then', () => {
    const MINUTE = 60_000;
    const refused = { ok: false, error: expect.stringContaining('private project') };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
      setSessionBranch('branch', branchOf('private-chat'));
    });

    it('aren’t widened by a branch’s send, however long the turn ran', async () => {
      withCloud('branch');
      await send('private-chat');
      beginRunningTurn('req-private', ['private-chat'], null);
      vi.setSystemTime(1_000_000 + 30 * MINUTE);
      // Another chat's send doesn't make the running one forgotten.
      await send('b');
      endRunningTurn('req-private');
      vi.setSystemTime(1_000_000 + 39 * MINUTE);
      expect(await send('branch')).toMatchObject(refused);
      expect(reaches('private-chat')).toEqual([LOCAL]);
      vi.setSystemTime(1_000_000 + 41 * MINUTE);
      expect((await send('branch')).ok).toBe(true);
      expect(reaches(routerKeyFor('branch'))).toEqual([LOCAL, CLOUD]);
    });

    it('aren’t widened by a send between the private send and its turn', async () => {
      withCloud('branch');
      await send('private-chat');
      expect(await send('branch')).toMatchObject(refused);
    });

    it('aren’t widened by a branch’s send that needs an apply', async () => {
      withCloud('branch');
      await send('private-chat');
      clearLastAppliedLlm();
      expect(await send('branch')).toMatchObject(refused);
      expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    });

    it('lose the cloud when the private chat is a branch, and its key’s chain is gone or its parent’s', async () => {
      setSessionBranch('private-chat', branchOf('open-chat'));
      withCloud('open-chat');
      await send('open-chat');
      expect(reaches('open-chat')).toEqual([LOCAL, CLOUD]);
      await send('private-chat');
      beginRunningTurn('req-private', ['private-chat'], null);
      endRunningTurn('req-private');
      withCloud('b');
      await send('b');
      service.clearSessionRouterChain('open-chat');
      expect(reaches('open-chat')).toEqual([LOCAL]);
      expect(await send('open-chat')).toMatchObject(refused);
      vi.setSystemTime(1_000_000 + 11 * MINUTE);
      expect(reaches('open-chat')).toEqual([LOCAL, CLOUD]);
    });

    it('don’t hold back the chat itself', async () => {
      withCloud('private-chat');
      await send('private-chat');
      setConversationProjectId(['private-chat'], null);
      expect((await send('private-chat')).ok).toBe(true);
      expect(reaches('private-chat')).toEqual([LOCAL, CLOUD]);
    });
  });

  it('are cut for the project the chat is in now, though it was sent under an older runtime id', async () => {
    setStoredSessionAlias('a-old', 'a');
    setConversationProjectId(['a-old', 'a'], null);
    withCloud('a-old');
    await send('a-old');
    setConversationProjectId(['a'], 'p1');
    expect(reaches('a')).toEqual([LOCAL]);
  });

  it('leave the default private when a wider send lands before the private turn is listed', async () => {
    withCloud('b');
    await send('private-chat');
    await send('b');
    beginRunningTurn('req-private', ['private-chat'], null);
    expect(reaches('private-chat')).toEqual([LOCAL]);
    expect(reaches('unknown')).toEqual([LOCAL]);
    expect(reaches('b')).toEqual([LOCAL, CLOUD]);
  });
});

describe('what a turn without a record of its own went to', () => {
  beforeEach(async () => {
    const endpointUrl = 'http://192.168.1.20:11434/v1';
    await saveLocalLlmEndpoint({ runtime: 'ollama', endpointUrl: `${endpointUrl}/`, modelId: 'qwen3:14b' });
    setLastAppliedLlm({ ...appliedLocal, endpointUrl });
    lone('a');
    withCloud('b');
  });

  it('is the lone local model, though another chat’s send changed the default since', async () => {
    await send('a');
    beginRunningTurn('req-a', ['a'], null);
    await send('b');
    expect(await noteWordsCrossing('a', 1_000)).toBe(true);
    expect(getSessionCrossings('a').entries).toHaveLength(1);
  });

  it('is unknown for a chat with a fallback, though a lone local send set the default since', async () => {
    await send('b');
    beginRunningTurn('req-b', ['b'], null);
    await send('a');
    expect(await noteWordsCrossing('b', 1_000)).toBe(false);
  });

  it('is read for a branched chat from the record under its parent’s key', async () => {
    setSessionBranch('branch', branchOf('b'));
    withCloud('branch');
    await send('branch');
    router.options!.onServed!({
      sessionKey: 'b', entryKey: CLOUD, slot: 'openrouter', modelId: 'm', fellBack: true, requestedAt: 2_000, at: 2_000,
    });
    expect(await noteWordsCrossing('branch', 1_000)).toBe(true);
    expect(getSessionCrossings('branch').entries).toHaveLength(1);
  });

  it('marks the local model answering again after a fallback, only for the chat that can use nothing else', async () => {
    const { appendSessionInferenceMark } = await import('../hermesAgentStore');
    for (const chat of ['a', 'b']) {
      appendSessionInferenceMark(chat, { kind: 'fell-back', provider: 'openrouter', modelId: 'm' });
      await send(chat);
    }
    noteFallbackServed('a', 1_000, true);
    expect(listSessionInferenceMarks('a').at(-1)).toMatchObject({ kind: 'recovered', provider: 'local', modelId: 'qwen3:14b' });
    await send('a');
    noteFallbackServed('b', 1_000, true);
    expect(listSessionInferenceMarks('b')).toHaveLength(1);
  });

  it('is never another chat’s answer, such as while this one waits at the gate and is stopped', async () => {
    await send('a');
    beginRunningTurn('req-a', ['a'], null);
    await send('b');
    router.options!.onServed!({
      sessionKey: 'b', entryKey: CLOUD, slot: 'openrouter', modelId: 'm', fellBack: true, requestedAt: 2_000, at: 2_000,
    });
    noteFallbackServed('a', 1_000, false);
    expect(listSessionInferenceMarks('a')).toEqual([]);
    noteFallbackServed('b', 1_000);
    expect(listSessionInferenceMarks('b')).toHaveLength(1);
  });
});

describe('turns in line', () => {
  const localTurns = (limit = 1) => {
    turnServer = async () => ({ server: 'http://127.0.0.1:11434', limit });
  };
  const loneCloud = (chat: string) =>
    setSessionInference(chat, { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', fallbacks: [] });
  /** A send that keeps its place, as a chat's turn does until its reply ends. */
  const start = (chat: string, turn: TurnPlace = takePlace(chat)) => ({
    turn,
    ready: ensureResolvedInferenceReady(chat, undefined, turn),
  });
  /** As the stack does: the proxy points at one provider, or at the router. */
  const applyAsTheStackDoes = async (connection: {
    slot: 'local' | 'openrouter';
    endpointUrl: string;
    modelId: string;
    plan?: { chain: RouterChain };
  }) => {
    if (connection.plan) service.setInferenceRouterChain(connection.plan.chain);
    setLastAppliedLlm({
      slot: connection.slot,
      endpointUrl: connection.endpointUrl,
      modelId: connection.modelId,
      ...(connection.plan ? { routed: true, contextLength: connection.plan.chain.contextLength } : {}),
      appliedAt: '2026-12-30T00:00:00.000Z',
    });
    return { success: true };
  };
  const signalled = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  };

  beforeEach(() => {
    applyLlmConnectionToHermes.mockImplementation(applyAsTheStackDoes);
  });

  it('a private chat that is still checking keeps another chat from moving Hermes to a cloud model', async () => {
    const lookup = signalled();
    turnServer = async () => {
      await lookup.opened;
      return { server: 'http://127.0.0.1:11434', limit: 1 };
    };
    loneCloud('open-chat');
    const mine = start('private-chat');
    const other = start('open-chat');
    expect(await other.ready).toMatchObject({ ok: false, wait: 'switch' });
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    lookup.open();
    expect((await mine.ready).ok).toBe(true);
    expect(reaches('private-chat')).toEqual([LOCAL]);

    // Its reply ends, and only then does the other chat get its model.
    const slot = other.turn.wait();
    expect(applyLlmConnectionToHermes).not.toHaveBeenCalled();
    mine.turn.leave();
    expect((await slot).kind).toBe('admitted');
    expect((await start('open-chat', other.turn).ready).ok).toBe(true);
    expect(applyLlmConnectionToHermes).toHaveBeenCalledOnce();
  });

  it('a private chat checks only after another chat’s move to a cloud model, and then waits for its reply', async () => {
    const apply = signalled();
    applyLlmConnectionToHermes.mockImplementationOnce(async (connection) => {
      await apply.opened;
      return applyAsTheStackDoes(connection);
    });
    loneCloud('open-chat');
    const other = start('open-chat');
    await vi.waitFor(() => expect(applyLlmConnectionToHermes).toHaveBeenCalledOnce());
    const mine = start('private-chat');
    const settled = vi.fn();
    void mine.ready.then(settled);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    apply.open();
    expect((await other.ready).ok).toBe(true);
    expect(await mine.ready).toEqual({ ok: false, wait: 'switch', model: 'qwen3:14b' });
    expect(service.sessionRouterChain('private-chat')).toBeNull();

    const slot = mine.turn.wait();
    other.turn.leave();
    expect((await slot).kind).toBe('admitted');
    expect((await start('private-chat', mine.turn).ready).ok).toBe(true);
    expect(applyLlmConnectionToHermes).toHaveBeenLastCalledWith(
      expect.objectContaining({ slot: 'local' }),
      expect.anything()
    );
    expect(reaches('private-chat')).toEqual([LOCAL]);
  });

  it('two overlapping sends of one chat register their chains in send order', async () => {
    const lookup = signalled();
    turnServer = async () => {
      await lookup.opened;
      return null;
    };
    lone('a');
    const first = start('a');
    // Planned as a lone local chat; the second is sent after the chat gained a fallback.
    await vi.waitFor(() => expect(first.turn.enter()).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));
    turnServer = null;
    withCloud('a');
    const second = start('a');
    expect(await second.ready).toMatchObject({ ok: false, wait: 'none' });
    expect(service.sessionRouterChain('a')).toBeNull();
    const slot = second.turn.wait();
    lookup.open();
    expect((await first.ready).ok).toBe(true);
    expect(reaches('a')).toEqual([LOCAL]);
    expect((await slot).kind).toBe('admitted');
    // The first still runs on its own chain, so the second waits for it.
    expect(await start('a', second.turn).ready).toMatchObject({ ok: false, wait: 'chat' });
    const again = second.turn.wait();
    expect(reaches('a')).toEqual([LOCAL]);
    first.turn.leave();
    expect((await again).kind).toBe('admitted');
    expect((await start('a', second.turn).ready).ok).toBe(true);
    expect(reaches('a')).toEqual([LOCAL, CLOUD]);
  });

  it('a turn that waits for the local server leaves no chain behind', async () => {
    localTurns();
    withCloud('b');
    const a = start('a');
    expect((await a.ready).ok).toBe(true);
    const b = start('b');
    expect(await b.ready).toEqual({ ok: false, wait: 'server', model: 'qwen3:14b' });
    expect(service.sessionRouterChain('b')).toBeNull();
    // It is planned afresh once its place comes up.
    lone('b');
    const slot = b.turn.wait();
    a.turn.leave();
    await slot;
    expect((await start('b', b.turn).ready).ok).toBe(true);
    expect(reaches('b')).toEqual([LOCAL]);
  });

  it('a branch with a wider chain waits for its private parent’s reply, and is refused for ten minutes after it', async () => {
    setSessionBranch('branch', branchOf('private-chat'));
    withCloud('branch');
    const parent = start('private-chat');
    expect((await parent.ready).ok).toBe(true);
    const branch = start('branch');
    expect(await branch.ready).toEqual({ ok: false, wait: 'chat', model: 'qwen3:14b' });
    expect(reaches('private-chat')).toEqual([LOCAL]);
    const slot = branch.turn.wait();
    parent.turn.leave();
    expect((await slot).kind).toBe('admitted');
    expect(await start('branch', branch.turn).ready).toEqual({
      ok: false,
      error:
        'This chat shares its history with a private project’s chat that replied in the last few minutes, and it ' +
        'can use a model that isn’t private. Try again in a few minutes.',
    });
    expect(reaches('private-chat')).toEqual([LOCAL]);
  });

  it('a branch on the same chain runs beside its parent, and one on another waits', async () => {
    setSessionBranch('branch', branchOf('parent'));
    withCloud('parent');
    withCloud('branch');
    const parent = start('parent');
    await parent.ready;
    const branch = start('branch');
    expect((await branch.ready).ok).toBe(true);
    branch.turn.leave();
    lone('branch');
    expect(await start('branch').ready).toMatchObject({ ok: false, wait: 'chat' });
    expect(reaches('parent')).toEqual([LOCAL, CLOUD]);
  });

  it('a parent’s later sends queue behind the branch that waits for it, so the branch gets its turn', async () => {
    setSessionBranch('branch', branchOf('parent'));
    lone('parent');
    withCloud('branch');
    const first = start('parent');
    await first.ready;
    const branch = start('branch');
    expect(await branch.ready).toMatchObject({ ok: false, wait: 'chat' });
    const branchSlot = branch.turn.wait();
    const next = start('parent');
    expect(await next.ready).toMatchObject({ ok: false, wait: 'chat' });
    const nextSlot = next.turn.wait();
    first.turn.leave();
    expect((await branchSlot).kind).toBe('admitted');
    expect((await start('branch', branch.turn).ready).ok).toBe(true);
    branch.turn.leave();
    expect((await nextSlot).kind).toBe('admitted');
  });

  it('a parent’s later send whose check ends first still lets the branch go before it', async () => {
    setSessionBranch('branch', branchOf('parent'));
    lone('parent');
    withCloud('branch');
    const first = start('parent');
    await first.ready;
    const branch = start('branch');
    await branch.ready;
    const branchSlot = branch.turn.wait();
    const next = start('parent');
    await next.ready;
    const nextSlot = next.turn.wait();
    first.turn.leave();
    expect((await branchSlot).kind).toBe('admitted');
    // The branch has its place but hasn't checked yet when the parent's send looks again.
    const settled = vi.fn();
    void nextSlot.then(settled);
    await new Promise((resolve) => setImmediate(resolve));
    if (settled.mock.calls.length > 0) {
      expect(await start('parent', next.turn).ready).toMatchObject({ ok: false, wait: 'chat' });
    }
    expect((await start('branch', branch.turn).ready).ok).toBe(true);
    expect(reaches('parent')).toEqual([LOCAL, CLOUD]);
  });

  it('a private chat checks again when an outside apply moved Hermes to a cloud model during its check', async () => {
    const lookup = signalled();
    turnServer = async () => {
      await lookup.opened;
      return null;
    };
    const mine = start('private-chat');
    await vi.waitFor(() => expect(mine.turn.enter()).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));
    const hold = holdLineForApply({ always: true })!;
    await applyAsTheStackDoes({ slot: 'openrouter', endpointUrl: 'https://openrouter.ai/api/v1', modelId: 'm' });
    hold.release();
    lookup.open();
    expect(await mine.ready).toMatchObject({ ok: false });
    expect(await mine.ready).toHaveProperty('wait');
    expect(service.sessionRouterChain('private-chat')).toBeNull();
    expect((await mine.turn.wait()).kind).toBe('admitted');
    expect((await start('private-chat', mine.turn).ready).ok).toBe(true);
    expect(applyLlmConnectionToHermes).toHaveBeenCalledWith(expect.objectContaining({ slot: 'local' }), expect.anything());
  });

  it('checks again when Settings began an apply during its own', async () => {
    loneCloud('open-chat');
    let hold: ReturnType<typeof holdLineForApply> = null;
    applyLlmConnectionToHermes.mockImplementationOnce(async (connection) => {
      hold = holdLineForApply({ always: true });
      return applyAsTheStackDoes(connection);
    });
    const turn = start('open-chat');
    expect(await turn.ready).toMatchObject({ ok: false, wait: 'none' });
    const slot = turn.turn.wait();
    hold!.release();
    expect((await slot).kind).toBe('admitted');
    expect((await start('open-chat', turn.turn).ready).ok).toBe(true);
  });

  it('registers no chain when Settings began an apply during its own, on the routed path too', async () => {
    clearLastAppliedLlm();
    withCloud('b');
    applyLlmConnectionToHermes.mockImplementationOnce(async (connection) => {
      holdLineForApply({ always: true });
      return applyAsTheStackDoes(connection);
    });
    expect(await start('b').ready).toMatchObject({ ok: false, wait: 'none' });
    expect(service.sessionRouterChain('b')).toBeNull();
  });

  it('a held turn counts for nobody’s chain', async () => {
    beginRunningTurn('req-held', ['private-chat'], null, 'held');
    withCloud('b');
    expect((await send('b')).ok).toBe(true);
    expect(reaches('unknown')).toEqual([LOCAL, CLOUD]);
  });

  it('a turn that moved Hermes to the local model holds its slot there', async () => {
    localTurns();
    clearLastAppliedLlm();
    lone('a');
    expect((await start('a').ready).ok).toBe(true);
    lone('b');
    expect(await start('b').ready).toMatchObject({ ok: false, wait: 'server' });
  });
});
