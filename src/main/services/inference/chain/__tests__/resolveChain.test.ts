import { describe, expect, it } from 'vitest';
import type { InferenceChain } from '../../../../../shared/types/inferenceChain';
import {
  applyPrivacyLock,
  chainContextLength,
  describeInferenceChain,
  pickInferenceChain,
  type InferenceChainFacts,
} from '../resolveChain';
import type { PoolStatus } from '../../confidential/confidentialService';

const dana = { circleId: 'c1', providerId: 'dana' };

function facts(overrides: Partial<InferenceChainFacts> = {}): InferenceChainFacts {
  return {
    slotConfigured: (slot) => slot !== 'infrastructure',
    slotContextLength: (slot) => (slot === 'local' ? 32_768 : 200_000),
    circleJoined: () => true,
    peerOffer: () => ({ 'qwen3-32b': { contextLength: 65_536 } }),
    providerOnline: () => true,
    providerPrivate: () => false,
    providerTrusted: () => true,
    ...overrides,
  };
}

const chain: InferenceChain = [
  { slot: 'peer', peer: dana, modelId: 'qwen3-32b' },
  { slot: 'local', modelId: 'qwen3:14b' },
  { slot: 'openrouter', modelId: 'anthropic/claude-sonnet-5-5' },
];

describe('pickInferenceChain', () => {
  it('takes the first level that has a chain, without merging', () => {
    const project: InferenceChain = [{ slot: 'local' }];
    const app: InferenceChain = [{ slot: 'openrouter' }];
    expect(pickInferenceChain({ chat: chain, project, app })).toEqual({
      chain,
      provenance: 'chat-override',
    });
    expect(pickInferenceChain({ chat: [], project, app })).toEqual({
      chain: project,
      provenance: 'project-default',
    });
    expect(pickInferenceChain({ chat: null, app })?.provenance).toBe('app-default');
    expect(pickInferenceChain({})).toBeNull();
  });
});

describe('describeInferenceChain', () => {
  it('marks privacy and context for each entry', () => {
    const states = describeInferenceChain(chain, facts());
    expect(states.map((s) => [s.key, s.private, s.contextLength, s.stale])).toEqual([
      ['peer:c1:dana:qwen3-32b', false, 65_536, null],
      ['local:qwen3:14b', true, 32_768, null],
      ['openrouter:anthropic/claude-sonnet-5-5', false, 200_000, null],
    ]);
  });

  it('counts a shared model as private only when its provider is marked private', () => {
    const states = describeInferenceChain(chain, facts({ providerPrivate: (id) => id === 'dana' }));
    expect(states[0].private).toBe(true);
  });

  it('marks stale entries with the reason', () => {
    const entries: InferenceChain = [
      { slot: 'infrastructure' },
      { slot: 'peer', peer: dana, modelId: 'qwen3-32b' },
      { slot: 'peer', peer: { circleId: 'c2', providerId: 'eli' }, modelId: 'llama' },
      { slot: 'peer', peer: { circleId: 'c3', providerId: 'fay' }, modelId: 'gone' },
      { slot: 'peer', peer: { circleId: 'c4', providerId: 'gus' }, modelId: 'other' },
    ];
    const states = describeInferenceChain(
      entries,
      facts({
        circleJoined: (id) => id !== 'c1',
        peerOffer: (peer) => (peer.providerId === 'eli' ? null : { other: {} }),
        providerTrusted: (id) => id !== 'gus',
      })
    );
    expect(states.map((s) => s.stale)).toEqual([
      'slot-not-configured',
      'left-circle',
      'offer-withdrawn',
      'model-not-offered',
      'provider-untrusted',
    ]);
    expect(states.every((s) => s.contextLength === undefined)).toBe(true);
  });
});

describe('a confidential pool', () => {
  const pool = { slot: 'confidential' as const, modelId: 'qwen' };
  const serving = (status: Partial<PoolStatus> = {}) =>
    facts({
      poolStatus: (modelId) =>
        modelId === 'qwen' ? { serves: true, servesPrivate: false, contextLength: 8_192, ...status } : undefined,
    });

  it('is stale pool-no-provider when no provider serves it, never private, and keys by its model', () => {
    const [state] = describeInferenceChain([pool], facts());
    expect(state).toEqual({ entry: pool, key: 'confidential:qwen', stale: 'pool-no-provider', private: false });
    const [none] = describeInferenceChain([pool], serving({ serves: false, contextLength: null }));
    expect(none.stale).toBe('pool-no-provider');
  });

  it('serves when a provider does, with the status’s context', () => {
    const [state] = describeInferenceChain([pool], serving());
    expect(state).toEqual({ entry: pool, key: 'confidential:qwen', stale: null, private: false, contextLength: 8_192 });
  });

  it('is private exactly when a provider at the private minimum serves it', () => {
    expect(describeInferenceChain([pool], serving({ servesPrivate: true }))[0].private).toBe(true);
    expect(describeInferenceChain([pool], serving({ servesPrivate: false }))[0].private).toBe(false);
  });

  it('sizes the chain when it serves, and leaves it alone when it doesn’t', () => {
    const chain = [{ slot: 'local' as const }, pool];
    expect(chainContextLength(describeInferenceChain(chain, serving()))).toBe(8_192);
    expect(chainContextLength(describeInferenceChain(chain, facts()))).toBe(32_768);
  });
});

describe('an offline provider', () => {
  const offline = facts({ providerOnline: () => false });

  it('is stale, and keeps its context so that coming and going doesn’t resize Hermes', () => {
    const [peer] = describeInferenceChain(chain, offline);
    expect(peer).toMatchObject({ stale: 'provider-offline', contextLength: 65_536 });
    expect(chainContextLength([peer])).toBe(65_536);
  });

  it('says untrusted first: that one needs the user, this one passes', () => {
    const [peer] = describeInferenceChain(chain, { ...offline, providerTrusted: () => false });
    expect(peer.stale).toBe('provider-untrusted');
  });

  it('still counts as a private entry, so the send isn’t blamed on privacy', () => {
    const entries = describeInferenceChain(chain.slice(0, 1), { ...offline, providerPrivate: () => true });
    expect(applyPrivacyLock(entries, true)).toEqual({ ok: true, entries });
  });
});

describe('applyPrivacyLock', () => {
  it('leaves the chain alone when the project is not locked', () => {
    const states = describeInferenceChain(chain, facts());
    expect(applyPrivacyLock(states, false)).toEqual({ ok: true, entries: states });
  });

  it('cuts the chain at the first entry that is not private', () => {
    const states = describeInferenceChain(
      [{ slot: 'local' }, { slot: 'openrouter' }, { slot: 'local', modelId: 'other' }],
      facts()
    );
    const locked = applyPrivacyLock(states, true);
    expect(locked.ok && locked.entries.map((s) => s.key)).toEqual(['local:']);
  });

  it('refuses when no usable private entry comes before the cut', () => {
    const states = describeInferenceChain(chain, facts());
    expect(applyPrivacyLock(states, true)).toEqual({ ok: false, reason: 'no-private-entry' });

    const staleLocal = describeInferenceChain([{ slot: 'local' }], facts({ slotConfigured: () => false }));
    expect(applyPrivacyLock(staleLocal, true).ok).toBe(false);
  });
});

describe('a catalog provider', () => {
  it('is not private, so the privacy lock cuts it', () => {
    const states = describeInferenceChain(
      [{ slot: 'local' }, { slot: 'provider:huggingface' }, { slot: 'local', modelId: 'other' }],
      facts()
    );
    expect(states.map((s) => [s.key, s.private, s.stale])).toEqual([
      ['local:', true, null],
      ['provider:huggingface:', false, null],
      ['local:other', true, null],
    ]);
    const locked = applyPrivacyLock(states, true);
    expect(locked.ok && locked.entries.map((s) => s.key)).toEqual(['local:']);
  });

  it('is stale slot-not-configured once it leaves the catalog, whatever the slot store says', () => {
    const [state] = describeInferenceChain([{ slot: 'provider:gone' as never }], facts({ slotConfigured: () => true }));
    expect(state).toMatchObject({ stale: 'slot-not-configured', private: false });
  });
});

describe('chainContextLength', () => {
  it('is the smallest known context among usable entries', () => {
    expect(chainContextLength(describeInferenceChain(chain, facts()))).toBe(32_768);
    expect(chainContextLength(describeInferenceChain([{ slot: 'infrastructure' }], facts()))).toBeUndefined();
  });
});
