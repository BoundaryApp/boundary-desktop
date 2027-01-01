import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_POOL_SETTINGS, type TrustLevel } from '../../../../shared/types/confidential';
import type { PoolStatus } from '../confidential/confidentialService';
import type { PoolStop } from '../../../../shared/types/confidentialState';
import type { PeerModelRef } from '@boundary/circles/shared';
import type { InferenceChainEntry } from '../../../../shared/types/inferenceChain';

let appShared: InferenceChainEntry | null = null;
let appFallbacks: InferenceChainEntry[] = [];
let appDefaultSlot = 'local';
let appDefaultModel: string | null = null;
const connections: Record<
  string,
  { endpointUrl: string; modelId: string; apiKey?: string; authScheme?: 'bearer' } | null
> = {};
const slotReads: string[] = [];
vi.mock('../../onboarding/OpenAiOnboardingStore', () => ({
  getSlotLlmConnection: async (slot: string) => {
    slotReads.push(slot);
    if (lookup.slotDelayMs) await new Promise((resolve) => setTimeout(resolve, lookup.slotDelayMs));
    return connections[slot] ?? null;
  },
}));
vi.mock('../appInferenceChoice', () => ({
  getAppDefaultSlot: () => appDefaultSlot,
  getAppDefaultModel: () => appDefaultModel,
  getAppFallbacks: () => appFallbacks,
  getAppSharedModel: () => appShared,
}));
const lookup = vi.hoisted(() => ({ delayMs: 0, slotDelayMs: 0, models: [] as string[] }));
vi.mock('../../assistant/hermesProfileLimits', () => ({
  lookupModelContextLength: async ({ modelId }: { modelId: string }) => {
    lookup.models.push(modelId);
    if (lookup.delayMs) await new Promise((resolve) => setTimeout(resolve, lookup.delayMs));
    return 65_536;
  },
}));
const repliesAtOnce = vi.hoisted(() => vi.fn(async (_llm: { endpointUrl: string; modelId: string }) => ({ server: '', limit: 3 })));
vi.mock('../../assistant/hermes/workloadLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../assistant/hermes/workloadLimits')>()),
  resolveRepliesAtOnce: repliesAtOnce,
}));
const diag = vi.hoisted(() => vi.fn());
vi.mock('../../../../../packages/circles/src/main/circlesDiagnostics', () => ({ diag, short: (key: string) => key.slice(0, 8) }));

/** What the Circles running now say: joined Circles and each provider's available offer. */
const circles = {
  running: true,
  offline: new Set<string>(),
  joined: new Set<string>(),
  offers: new Map<string, Record<string, { contextLength?: number }>>(),
  trusted: new Set<string>(),
  private: new Set<string>(),
};
vi.mock('../../../../../packages/circles/src/main/circlesService', () => ({
  ensureCirclesStarted: async (): Promise<void> => undefined,
  sharedModelFacts: () => ({
    running: circles.running,
    identity: 'f'.repeat(64),
    providerName: () => 'Bo',
    providerOnline: (peer: PeerModelRef) => !circles.offline.has(peer.providerId),
    circleJoined: (circleId: string) => circles.joined.has(circleId),
    peerOffer: (peer: PeerModelRef) => circles.offers.get(`${peer.circleId}/${peer.providerId}`) ?? null,
    providerTrusted: (id: string) => circles.trusted.has(id),
    providerPrivate: (id: string) => circles.private.has(id),
  }),
}));
// Production code imports Circles through its entry; expose the mocks above through it.
vi.mock('@boundary/circles/main', async () => ({ ...(await import('../../../../../packages/circles/src/main/circlesDiagnostics')), ...(await import('../../../../../packages/circles/src/main/circlesService')) }));

const { describeAppStack, planAppInferenceChain, planInferenceChain, setInferenceChainConfidential, sharedModelCantServe } =
  await import('../inferenceChainService');

const PEER: PeerModelRef = { circleId: 'c'.repeat(64), providerId: 'a'.repeat(64) };
const shared = (modelId = 'qwen3-8b'): InferenceChainEntry => ({ slot: 'peer', modelId, peer: PEER });
const primary = { slot: 'openrouter' as const, modelId: 'anthropic/claude' };

beforeEach(() => {
  for (const key of Object.keys(connections)) delete connections[key];
  connections.openrouter = { endpointUrl: 'https://openrouter.ai/api/v1', modelId: 'anthropic/claude', apiKey: 'sk' };
  appShared = null;
  appFallbacks = [];
  appDefaultSlot = 'local';
  appDefaultModel = null;
  slotReads.length = 0;
  circles.running = true;
  circles.offline = new Set();
  circles.joined = new Set([PEER.circleId]);
  circles.offers = new Map([[`${PEER.circleId}/${PEER.providerId}`, { 'qwen3-8b': { contextLength: 16_384 } }]]);
  circles.trusted = new Set([PEER.providerId]);
  circles.private = new Set();
  lookup.delayMs = 0;
  lookup.slotDelayMs = 0;
  lookup.models.length = 0;
  diag.mockClear();
});

describe('a chain that starts with a shared model (ADR 0036)', () => {
  const first = { slot: 'peer' as const, modelId: 'qwen3-8b', peer: PEER };

  it('routes one entry, because a shared model has no direct endpoint', async () => {
    const plan = await planInferenceChain(first, []);
    expect(plan).toMatchObject({ kind: 'routed', slowestUrl: 'http://circle-peer' });
    if (plan.kind !== 'routed') return;
    expect(plan.offline).toBeUndefined();
    expect(plan.chain.modelId).toBe('qwen3-8b');
    // Hermes's context comes from the offer.
    expect(plan.chain.contextLength).toBe(16_384);
  });

  it('refuses, naming the reason, when nothing can serve', async () => {
    const cases: Array<[() => void, RegExp]> = [
      [() => (circles.offers = new Map()), /Bo isn’t sharing qwen3-8b/],
      [() => (circles.offers = new Map([[`${PEER.circleId}/${PEER.providerId}`, { other: {} }]])), /Bo no longer shares/],
      [() => (circles.trusted = new Set()), /Turn on Trusted for Bo/],
      [() => (circles.joined = new Set()), /no longer in the Circle/],
      [() => { circles.joined = new Set(); circles.running = false; }, /Circles aren’t connected/],
    ];
    for (const [change, reason] of cases) {
      change();
      expect(await planInferenceChain(first, [])).toEqual({ kind: 'refused', error: expect.stringMatching(reason) });
      circles.running = true;
      circles.joined = new Set([PEER.circleId]);
      circles.trusted = new Set([PEER.providerId]);
      circles.offers = new Map([[`${PEER.circleId}/${PEER.providerId}`, { 'qwen3-8b': { contextLength: 16_384 } }]]);
    }
  });

  it('says so when the only member left is offline, and stays routed for an apply', async () => {
    circles.offline = new Set([PEER.providerId]);
    expect(await planInferenceChain(first, [])).toMatchObject({
      kind: 'routed',
      offline: expect.stringMatching(/Bo's qwen3-8b is offline/),
    });
  });

  it('falls to a connected provider when the shared model can’t serve, through the router', async () => {
    circles.trusted = new Set();
    const plan = await planInferenceChain(first, [{ slot: 'openrouter' }]);
    expect(plan.kind).toBe('routed');
    if (plan.kind !== 'routed') return;
    expect(plan.offline).toBeUndefined();
    expect(Object.keys(plan.chain.upstreams)).toEqual(['openrouter:']);
  });

  it('keeps Hermes sized for a shared model that is away, so falling back restarts nothing', async () => {
    const before = await planInferenceChain(first, [{ slot: 'openrouter' }]);
    expect(before).toMatchObject({ kind: 'routed', slowestUrl: 'http://circle-peer' });
    const away: Array<() => void> = [
      () => circles.offers.clear(),
      () => circles.trusted.clear(),
      () => circles.offline.add(PEER.providerId),
    ];
    for (const leave of away) {
      circles.offers = new Map([[`${PEER.circleId}/${PEER.providerId}`, { 'qwen3-8b': {} }]]);
      circles.trusted = new Set([PEER.providerId]);
      circles.offline = new Set();
      leave();
      const plan = await planInferenceChain(first, [{ slot: 'openrouter' }]);
      expect(plan).toMatchObject({ kind: 'routed', slowestUrl: 'http://circle-peer' });
      expect(plan.kind === 'routed' && Object.keys(plan.chain.upstreams)).toEqual(['openrouter:']);
    }
  });

  describe('the context length while the shared model is away', () => {
    const offerKey = `${PEER.circleId}/${PEER.providerId}`;
    const sizedFor = async (model: string): Promise<number | undefined> => {
      const plan = await planInferenceChain({ ...first, modelId: model }, [{ slot: 'openrouter' }]);
      if (plan.kind !== 'routed') throw new Error(plan.kind);
      return plan.chain.contextLength;
    };

    it('stays when the provider stops offering it, so the send that falls back restarts nothing', async () => {
      expect(await sizedFor('qwen3-8b')).toBe(16_384);
      circles.offers.clear();
      expect(await sizedFor('qwen3-8b')).toBe(16_384);
      circles.offers.set(offerKey, { other: { contextLength: 4_096 } });
      expect(await sizedFor('qwen3-8b')).toBe(16_384);
      // Inference shows the context replies are sized for.
      appShared = shared();
      appFallbacks = [{ slot: 'openrouter' }];
      const stack = await describeAppStack();
      expect(stack.contextLength).toBe(16_384);
      expect(stack.entries[0].contextLength).toBeUndefined();
    });

    it('follows the offer once the model is back', async () => {
      await sizedFor('qwen3-8b');
      circles.offers.set(offerKey, { 'qwen3-8b': { contextLength: 32_768 } });
      expect(await sizedFor('qwen3-8b')).toBe(32_768);
      circles.offers.clear();
      expect(await sizedFor('qwen3-8b')).toBe(32_768);
      // An offer that no longer states a length leaves none to keep.
      circles.offers.set(offerKey, { 'qwen3-8b': {} });
      expect(await sizedFor('qwen3-8b')).toBe(65_536);
      circles.offers.clear();
      expect(await sizedFor('qwen3-8b')).toBe(65_536);
    });

    it('is let go when the user leaves the Circle or stops trusting the provider', async () => {
      await sizedFor('qwen3-8b');
      circles.trusted.clear();
      expect(await sizedFor('qwen3-8b')).toBe(65_536);
      circles.trusted.add(PEER.providerId);
      circles.joined.clear();
      expect(await sizedFor('qwen3-8b')).toBe(65_536);
    });

    it('is the others’ for a model never seen with one', async () => {
      circles.offers.clear();
      expect(await sizedFor('never-offered')).toBe(65_536);
    });
  });

  it('has no offline stop while a provider can answer instead, and skips the offline one', async () => {
    circles.offline = new Set([PEER.providerId]);
    const plan = await planInferenceChain(first, [{ slot: 'openrouter' }]);
    expect(plan).toMatchObject({ kind: 'routed' });
    if (plan.kind !== 'routed') return;
    expect(plan.offline).toBeFalsy();
    expect(Object.keys(plan.chain.upstreams)).toEqual(['openrouter:']);
    expect(plan.chain.entries[0].stale).toBe('provider-offline');
  });

  it('leaves the router when an offline fallback was all that made it a chain', async () => {
    circles.offline = new Set([PEER.providerId]);
    const fallback = { slot: 'peer' as const, modelId: 'qwen3-8b', peer: PEER };
    expect(await planInferenceChain({ slot: 'openrouter', modelId: 'm' }, [fallback])).toEqual({ kind: 'direct' });
  });

  it('keeps the privacy lock: refused unless the provider is marked private', async () => {
    expect((await planInferenceChain(first, [], { privacyLocked: true })).kind).toBe('refused');
    circles.private = new Set([PEER.providerId]);
    expect((await planInferenceChain(first, [], { privacyLocked: true })).kind).toBe('routed');
  });

  it('plans the app default when one is stored', async () => {
    appShared = shared();
    expect((await planAppInferenceChain()).kind).toBe('routed');
  });

  it('won’t take an untrusted model or the user’s own as the app default', async () => {
    expect(await sharedModelCantServe(shared())).toBeNull();
    circles.trusted = new Set();
    expect(await sharedModelCantServe(shared())).toMatch(/Turn on Trusted/);
    expect(await sharedModelCantServe({ ...shared(), peer: { ...PEER, providerId: 'f'.repeat(64) } })).toMatch(/your own/i);
  });
});

describe('planInferenceChain with shared models', () => {
  it('routes a shared fallback through the Circles network, sized for it', async () => {
    const plan = await planInferenceChain(primary, [shared()]);
    expect(plan.kind).toBe('routed');
    if (plan.kind !== 'routed') return;
    const key = plan.chain.entries[1].key;
    expect(plan.chain.upstreams[key]).toEqual({ baseUrl: '', modelId: 'qwen3-8b', peer: PEER, label: "Bo's qwen3-8b" });
    // The smallest context in the chain is the shared model's, from its offer.
    expect(plan.chain.contextLength).toBe(16_384);
    // Sized like a local server: a member's own machine, maybe with a queue.
    expect(plan.slowestUrl).toBe('http://circle-peer');
    expect(plan.chain.entries[1]).toMatchObject({ stale: null, private: false });
  });

  it('marks a shared entry stale when the Circle is left, the offer is gone or the model isn’t offered', async () => {
    const cases: Array<[() => void, InferenceChainEntry, string]> = [
      [() => circles.joined.clear(), shared(), 'left-circle'],
      [() => circles.offers.clear(), shared(), 'offer-withdrawn'],
      [() => undefined, shared('llama-70b'), 'model-not-offered'],
      [() => circles.trusted.clear(), shared(), 'provider-untrusted'],
    ];
    for (const [arrange, entry, reason] of cases) {
      circles.trusted = new Set([PEER.providerId]);
      circles.joined = new Set([PEER.circleId]);
      circles.offers = new Map([[`${PEER.circleId}/${PEER.providerId}`, { 'qwen3-8b': {} }]]);
      arrange();
      // With the shared entry stale only one usable entry is left, so llm-proxy goes direct.
      expect(await planInferenceChain(primary, [entry])).toEqual({ kind: 'direct' });
      connections.local = { endpointUrl: 'http://127.0.0.1:1234/v1', modelId: 'qwen3:14b' };
      const plan = await planInferenceChain(primary, [entry, { slot: 'local' }]);
      expect(plan.kind === 'routed' && plan.chain.entries[1].stale).toBe(reason);
      expect(plan.kind === 'routed' && Object.keys(plan.chain.upstreams)).not.toContain(
        plan.kind === 'routed' ? plan.chain.entries[1].key : ''
      );
      delete connections.local;
    }
  });

  it('cuts a shared model out of a privacy-locked chain unless its provider is marked private', async () => {
    connections.local = { endpointUrl: 'http://127.0.0.1:1234/v1', modelId: 'qwen3:14b' };
    const lockedLocal = { slot: 'local' as const, modelId: 'qwen3:14b' };
    expect(await planInferenceChain(lockedLocal, [shared()], { privacyLocked: true })).toEqual({ kind: 'direct' });
    expect(await planInferenceChain(primary, [shared()], { privacyLocked: true })).toMatchObject({ kind: 'refused' });

    circles.private.add(PEER.providerId);
    const plan = await planInferenceChain(lockedLocal, [shared()], { privacyLocked: true });
    expect(plan.kind === 'routed' && plan.chain.entries.map((state) => state.private)).toEqual([true, true]);
  });
});

describe('local model servers and the model gate (ADR 0035)', () => {
  const local = { slot: 'local' as const, modelId: 'qwen' };

  beforeEach(() => {
    connections.local = { endpointUrl: 'http://127.0.0.1:1234/v1', modelId: 'qwen' };
    repliesAtOnce.mockClear();
  });

  it('routes a lone local model with its server’s limit', async () => {
    const plan = await planInferenceChain(local, [], { gateLocal: true });
    if (plan.kind !== 'routed') throw new Error(plan.kind);
    expect(plan.slowestUrl).toBe('http://127.0.0.1:1234/v1');
    const { limit } = plan.chain.upstreams['local:qwen'];
    expect(limit?.server).toBe('http://127.0.0.1:1234');
    expect(await limit?.requests()).toBe(3);
    expect(repliesAtOnce).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'qwen' }));
  });

  it('keeps a lone local model direct when the gate isn’t asked for, and a lone cloud model either way', async () => {
    expect(await planInferenceChain(local, [])).toEqual({ kind: 'direct' });
    expect(await planInferenceChain(primary, [], { gateLocal: true })).toEqual({ kind: 'direct' });
  });

  it('routes a lone cloud model when asked, with no limit and its key kept in the router', async () => {
    const plan = await planInferenceChain(primary, [], { routeCloud: true });
    if (plan.kind !== 'routed') throw new Error(plan.kind);
    const [upstream, ...others] = Object.values(plan.chain.upstreams);
    expect(others).toEqual([]);
    expect(upstream).toMatchObject({ baseUrl: connections[primary.slot]?.endpointUrl });
    expect(upstream.limit).toBeUndefined();
    expect(await planInferenceChain(local, [], { routeCloud: true })).toEqual({ kind: 'direct' });
  });

  it('asks nothing for the context it is told, and still asks for a chain with fallbacks', async () => {
    lookup.models.length = 0;
    const knownContext = { tokens: 8_192 };
    const plan = await planInferenceChain(primary, [], { routeCloud: true, knownContext });
    expect(plan).toMatchObject({ kind: 'routed', chain: { contextLength: 8_192 } });
    expect(lookup.models).toEqual([]);
    await planInferenceChain(primary, [{ slot: 'local', modelId: 'qwen' }], { routeCloud: true, knownContext });
    expect(lookup.models).toHaveLength(2);
  });

  it('limits the local entry of a longer chain, and no other', async () => {
    const plan = await planInferenceChain(local, [{ slot: 'openrouter' }, shared()]);
    if (plan.kind !== 'routed') throw new Error(plan.kind);
    expect(Object.values(plan.chain.upstreams).map((upstream) => upstream.limit?.server)).toEqual([
      'http://127.0.0.1:1234',
      undefined,
      undefined,
    ]);
  });

  it('routes the one local entry left of a chain', async () => {
    circles.trusted = new Set();
    const plan = await planInferenceChain(local, [shared()], { gateLocal: true });
    expect(plan.kind === 'routed' && Object.keys(plan.chain.upstreams)).toEqual(['local:qwen']);
  });

  it('routes the app default’s lone local model when asked', async () => {
    expect(await planAppInferenceChain()).toEqual({ kind: 'direct' });
    expect(await planAppInferenceChain({ gateLocal: true })).toMatchObject({ kind: 'routed' });
  });
});

describe('a chain with a catalog provider (ADR 0074)', () => {
  const huggingFace = { slot: 'provider:huggingface' as const, modelId: 'hf/model' };
  beforeEach(() => {
    connections['provider:huggingface'] = {
      endpointUrl: 'https://router.huggingface.co/v1',
      modelId: 'hf/model',
      apiKey: 'hf-key',
      authScheme: 'bearer',
    };
  });

  it('routes it before OpenRouter with the slot’s address, key and bearer auth', async () => {
    const plan = await planInferenceChain(huggingFace, [{ slot: 'openrouter' }]);
    expect(plan.kind).toBe('routed');
    if (plan.kind !== 'routed') return;
    expect(Object.keys(plan.chain.upstreams)).toEqual(['provider:huggingface:hf/model', 'openrouter:']);
    expect(plan.chain.upstreams['provider:huggingface:hf/model']).toMatchObject({
      baseUrl: 'https://router.huggingface.co/v1',
      apiKey: 'hf-key',
      authScheme: 'bearer',
      modelId: 'hf/model',
    });
  });

  it('plans a one-entry chain as direct', async () => {
    expect(await planInferenceChain(huggingFace, [])).toEqual({ kind: 'direct' });
  });
});

describe('the app stack for Inference', () => {
  it('lists the default slot, then its fallbacks, keyed as they are stored', async () => {
    connections.local = { endpointUrl: 'http://localhost:1234/v1', modelId: 'qwen3-32b' };
    appFallbacks = [shared(), { slot: 'openrouter' }];
    circles.private = new Set([PEER.providerId]);
    const stack = await describeAppStack();
    expect(stack.entries.map((state) => [state.key, state.stale, state.private, state.privateCut])).toEqual([
      ['local:', null, true, false],
      [`peer:${PEER.circleId}:${PEER.providerId}:qwen3-8b`, null, true, false],
      ['openrouter:', null, false, true],
    ]);
    expect(stack.contextLength).toBe(16_384);
    expect(stack.noPrivate).toBe(false);
  });

  it('marks a stale entry, and says when private projects can’t send', async () => {
    appShared = shared();
    appFallbacks = [{ slot: 'openrouter' }];
    circles.trusted = new Set();
    const stack = await describeAppStack();
    expect(stack.entries.map((state) => [state.stale, state.privateCut])).toEqual([
      ['provider-untrusted', true],
      [null, true],
    ]);
    expect(stack.noPrivate).toBe(true);
  });

  it('drops a fallback that resolves to an entry already listed', async () => {
    appFallbacks = [{ slot: 'openrouter', modelId: 'anthropic/claude' }];
    connections.local = { endpointUrl: 'http://localhost:1234/v1', modelId: 'qwen3-32b' };
    const stack = await describeAppStack();
    expect(stack.entries.map((state) => state.key)).toEqual(['local:', 'openrouter:anthropic/claude']);
  });
});

describe('an app first entry that names a model of its account', () => {
  beforeEach(() => {
    appDefaultSlot = 'openrouter';
    appDefaultModel = 'qwen/qwen3-8b';
  });

  it('keys the first entry by that model', async () => {
    appFallbacks = [{ slot: 'openrouter' }];
    const stack = await describeAppStack();
    expect(stack.entries.map((state) => state.key)).toEqual(['openrouter:qwen/qwen3-8b', 'openrouter:']);
  });

  it('routes to that model, even one no listing knows', async () => {
    appDefaultModel = 'gone/model-x';
    appFallbacks = [shared()];
    const plan = await planAppInferenceChain();
    expect(plan.kind).toBe('routed');
    if (plan.kind !== 'routed') return;
    expect(plan.chain.modelId).toBe('gone/model-x');
    expect(plan.chain.upstreams['openrouter:gone/model-x']?.modelId).toBe('gone/model-x');
  });
});

describe('a confidential pool in the chain', () => {
  const pool: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };
  /** What the confidential service says now, and the floors it was asked about. */
  const pools = { status: { serves: true, servesPrivate: false, contextLength: 8_192 } as PoolStatus, floors: [] as TrustLevel[] };

  beforeEach(() => {
    pools.status = { serves: true, servesPrivate: false, contextLength: 8_192 };
    pools.floors = [];
    setInferenceChainConfidential({
      poolSettings: () => ({ ...DEFAULT_POOL_SETTINGS, privateFloor: 'A' }),
      poolStatus: async (_modelId: string, { projectFloor }: { projectFloor: TrustLevel }) => {
        pools.floors.push(projectFloor);
        return pools.status;
      },
    });
  });
  afterEach(() => setInferenceChainConfidential(null));

  it('is stale pool-no-provider with no confidential service, and leaves the local context alone', async () => {
    setInferenceChainConfidential(null);
    connections.local = { endpointUrl: 'http://localhost:1234/v1', modelId: 'qwen3-32b' };
    appFallbacks = [pool];
    const stack = await describeAppStack();
    expect(stack.entries.map((state) => [state.key, state.stale, state.private, state.contextLength])).toEqual([
      ['local:', null, true, 65_536],
      ['confidential:qwen', 'pool-no-provider', false, undefined],
    ]);
    expect(stack.contextLength).toBe(65_536);
    // A pool isn't a stored slot, so the store is never asked for it.
    expect(slotReads).not.toContain('confidential');
    expect(await planInferenceChain({ slot: 'local', modelId: 'qwen3-32b' }, [pool])).toEqual({ kind: 'direct' });
  });

  it('serves in the app stack with its context, judged at the private minimum', async () => {
    connections.local = { endpointUrl: 'http://localhost:1234/v1', modelId: 'qwen3-32b' };
    appFallbacks = [pool];
    const stack = await describeAppStack();
    expect(stack.entries.map((state) => [state.key, state.stale, state.private, state.contextLength])).toEqual([
      ['local:', null, true, 65_536],
      ['confidential:qwen', null, false, 8_192],
    ]);
    expect(stack.contextLength).toBe(8_192);
    expect(pools.floors).toEqual(['A']);
  });

  it('routes a one-entry pool chain', async () => {
    const plan = await planInferenceChain({ slot: 'confidential', modelId: 'qwen' }, []);
    expect(plan).toMatchObject({ kind: 'routed', slowestUrl: 'https://confidential-pool.invalid' });
    if (plan.kind !== 'routed') return;
    expect(plan.chain.modelId).toBe('qwen');
    expect(plan.chain.contextLength).toBe(8_192);
    expect(plan.chain.upstreams).toEqual({
      'confidential:qwen': { baseUrl: '', modelId: 'qwen', pool: { modelId: 'qwen', privateProject: false }, label: 'Confidential qwen' },
    });
  });

  it('routes when the pool is the only usable fallback', async () => {
    connections.local = { endpointUrl: 'http://localhost:1234/v1', modelId: 'qwen3-32b' };
    const plan = await planInferenceChain({ slot: 'local', modelId: 'qwen3-32b' }, [pool]);
    expect(plan.kind).toBe('routed');
    if (plan.kind !== 'routed') return;
    expect(Object.keys(plan.chain.upstreams)).toEqual(['local:qwen3-32b', 'confidential:qwen']);
    // Local is the slower of the two, so Hermes waits as long as for it.
    expect(plan.slowestUrl).toBe('http://localhost:1234/v1');
  });

  it('refuses a chain that starts with a pool nobody serves', async () => {
    pools.status = { serves: false, servesPrivate: false, contextLength: null };
    expect(await planInferenceChain({ slot: 'confidential', modelId: 'qwen' }, [])).toEqual({
      kind: 'refused',
      error: 'No added provider serves qwen now. Your message wasn’t sent. You can pick another model in Inference.',
    });
  });

  it('is kept in a private project when it serves private projects, with the project’s floor', async () => {
    pools.status = { serves: true, servesPrivate: true, contextLength: 8_192 };
    connections.local = { endpointUrl: 'http://localhost:1234/v1', modelId: 'qwen3-32b' };
    const plan = await planInferenceChain({ slot: 'local', modelId: 'qwen3-32b' }, [pool, { slot: 'openrouter' }], {
      privacyLocked: true,
      projectFloor: 'B',
    });
    expect(plan.kind).toBe('routed');
    if (plan.kind !== 'routed') return;
    expect(pools.floors).toEqual(['B']);
    expect(plan.chain.entries.map((state) => state.key)).toEqual(['local:qwen3-32b', 'confidential:qwen']);
    expect(plan.chain.upstreams['confidential:qwen']?.pool).toEqual({ modelId: 'qwen', privateProject: true, projectFloor: 'B' });
  });

  it('is cut in a private project when it doesn’t serve private projects, and the plan is refused as before', async () => {
    pools.status = { serves: true, servesPrivate: false, contextLength: 8_192 };
    expect(await planInferenceChain({ slot: 'confidential', modelId: 'qwen' }, [], { privacyLocked: true })).toEqual({
      kind: 'refused',
      privacy: true,
      error: 'This project is private and this chat’s model isn’t, so your message wasn’t sent.',
    });
    expect(pools.floors).toEqual(['A']);
  });

  it('says why each added provider misses a locked project’s floor when its pool can’t serve it', async () => {
    pools.status = { serves: true, servesPrivate: false, contextLength: 8_192 };
    const stop: PoolStop = {
      modelId: 'qwen',
      floor: 'A',
      lowestPrecision: 'fp8',
      providers: [
        { providerId: 'prem', name: 'Prem', level: 'B', precision: null, reason: 'below-level', levelCapReason: null },
        { providerId: 'near', name: 'NEAR AI Cloud', level: 'B', precision: 'fp8', reason: 'below-level', levelCapReason: null },
      ],
    };
    const privateStop = vi.fn(async (): Promise<PoolStop | null> => stop);
    setInferenceChainConfidential({
      poolSettings: () => ({ ...DEFAULT_POOL_SETTINGS, privateFloor: 'A' }),
      poolStatus: async () => pools.status,
      privateStop,
    });
    expect(await planInferenceChain(primary, [pool], { privacyLocked: true })).toEqual({
      kind: 'refused',
      privacy: true,
      error: 'This project is private and this chat’s model isn’t, so your message wasn’t sent.',
      poolStop: stop,
    });
    expect(privateStop).toHaveBeenCalledWith('qwen', { projectFloor: 'A' });

    // A provider qualifies, so the pool isn't why the send stops: the refusal says nothing about it.
    privateStop.mockResolvedValue(null);
    expect(await planInferenceChain(primary, [pool], { privacyLocked: true })).not.toHaveProperty('poolStop');
    // A chain that isn't locked never asks.
    privateStop.mockClear();
    await planInferenceChain(primary, [pool]);
    expect(privateStop).not.toHaveBeenCalled();
  });

  it('may become the app default only while a provider serves it', async () => {
    expect(await sharedModelCantServe(pool)).toBeNull();
    pools.status = { serves: false, servesPrivate: false, contextLength: null };
    expect(await sharedModelCantServe(pool)).toBe('No added provider serves qwen now.');
  });

  it('names the model, and the providers a failed tool test holds back, when a pool can’t serve', async () => {
    pools.status = { serves: false, servesPrivate: false, contextLength: null };
    const poolBlocker = vi.fn(async () => ({ modelName: 'Qwen 3.8 27B', toolsFailed: [] as string[] }));
    setInferenceChainConfidential({
      poolSettings: () => ({ ...DEFAULT_POOL_SETTINGS, privateFloor: 'A' }),
      poolStatus: async () => pools.status,
      poolBlocker,
    });
    expect(await sharedModelCantServe(pool)).toBe('No added provider serves Qwen 3.8 27B now.');
    poolBlocker.mockResolvedValue({ modelName: 'Qwen 3.8 27B', toolsFailed: ['Privatemode'] });
    expect(await sharedModelCantServe(pool)).toBe(
      'No added provider serves Qwen 3.8 27B now. Privatemode failed its tool test, so it can’t run agent chats. Test it again on Connections.'
    );
    // A blocker that fails still leaves the model's id in the sentence.
    poolBlocker.mockRejectedValue(new Error('down'));
    expect(await sharedModelCantServe(pool)).toBe('No added provider serves qwen now.');
  });

  it('plans the app chain from a pool first', async () => {
    appShared = pool;
    const plan = await planAppInferenceChain();
    expect(plan).toMatchObject({ kind: 'routed', chain: { modelId: 'qwen' } });
  });
});

describe('a slow stack description', () => {
  it('looks contexts up together, logs each one’s slot and time, and logs nothing for a quick one', async () => {
    vi.useFakeTimers();
    try {
      await describeAppStack();
      expect(diag.mock.calls.some(([event]) => event === 'chain.describe-slow')).toBe(false);

      appFallbacks = [{ slot: 'openrouter' }];
      connections.local = { endpointUrl: 'http://192.168.1.20:1234/v1', modelId: 'qwen3-8b' };
      lookup.delayMs = 5_000;
      const described = describeAppStack();
      await vi.advanceTimersByTimeAsync(5_000);
      await described;
      const slow = diag.mock.calls.find(([event]) => event === 'chain.describe-slow');
      expect(slow?.[1]).toEqual({
        ms: 5_000,
        entries: 2,
        lookups: [
          { slot: 'local', ms: 5_000, found: true },
          { slot: 'openrouter', ms: 5_000, found: true },
        ],
      });
      expect(JSON.stringify(slow)).not.toMatch(/192\.168|openrouter\.ai|qwen3|claude/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the slots’ connections together', async () => {
    vi.useFakeTimers();
    try {
      appFallbacks = [{ slot: 'openrouter' }];
      lookup.slotDelayMs = 2_000;
      const described = describeAppStack();
      await vi.advanceTimersByTimeAsync(2_000);
      await described;
      expect(diag).toHaveBeenCalledWith('chain.describe-slow', expect.objectContaining({ ms: 2_000 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads each slot once and looks each slot and model up once', async () => {
    connections.local = { endpointUrl: 'http://localhost:1234/v1', modelId: 'qwen3-8b' };
    await planInferenceChain({ slot: 'local', modelId: 'qwen3-8b' }, [
      { slot: 'openrouter' },
      { slot: 'local' },
      { slot: 'openrouter', modelId: 'other/model' },
    ]);
    expect(slotReads).toEqual(['local', 'openrouter']);
    expect(lookup.models).toEqual(['qwen3-8b', 'anthropic/claude', 'other/model']);
  });
});
