import '../../../__tests__/asMac';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CirclesState } from '../../../../../packages/circles/src/shared/types';
import type { ConfidentialProviderView, ConfidentialState } from '../../../../shared/types/confidentialState';
import type { InferenceChainEntry } from '../../../../shared/types/inferenceChain';
import type { ListedModel } from '../../../../shared/types/onboarding';
import { BO, CIRCLE_KEY as CIRCLE, circleOffer, circleSnapshot, runningCircles } from '../../../__tests__/circleFixtures';
import { QWEN_RANKING, poolState } from '../../../__tests__/confidentialFixtures';
import { wordsZones } from '../../chat/composerZones';
import type { ChainContext, PoolContext } from '../entries';
import { describeStackRow, turnCostText } from '../stackRow';
import { RoutePillView } from '../StackList';

const circles: CirclesState = runningCircles({
  providers: { [BO]: { private: false, trusted: true } },
  circles: [circleSnapshot({ offers: [circleOffer({ models: [{ id: 'qwen3-8b', tools: true, contextLength: 32_768 }] })] })],
});

const slots: ChainContext['slots'] = {
  local: { configured: true, modelId: 'gemma-4-12b', endpointUrl: 'http://127.0.0.1:1234/v1' },
  openrouter: { configured: true, modelId: 'deepseek/deepseek-v4.1-flash' },
  'provider:huggingface': { configured: true, modelId: 'Qwen/Qwen3-8B' },
};

/** OpenRouter lists $1 in and $4 out per million tokens, and no cached price. */
const listed: ChainContext['listed'] = {
  openrouter: [
    {
      id: 'deepseek/deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash',
      contextLength: 131_072,
      pricing: { promptPerToken: '0.000001', completionPerToken: '0.000004' },
    } satisfies ListedModel,
  ],
};

const state = poolState() as Extract<ConfidentialState, { enabled: true }>;
const near = state.providers.find((provider) => provider.id === 'near')!;
const prem = state.providers.find((provider) => provider.id === 'prem')!;

/** Pools with NEAR AI at level A and Prem at `premLevel`, both added unless `premAdded` is false. */
function pools({ premLevel = 'B', premAdded = true, floor = 'B' } = {}): PoolContext {
  const list: ConfidentialProviderView[] = [
    { ...near, level: 'A', catalogLevel: 'A' },
    { ...prem, level: premLevel as 'A' | 'B' | 'C', added: premAdded },
  ];
  return {
    models: state.models,
    providers: list,
    rankings: { qwen: { ...QWEN_RANKING, floor: floor as 'A' | 'B' } },
    floor: floor as 'A' | 'B',
  };
}

const ctx = (overrides: Partial<ChainContext> = {}): ChainContext => ({ slots, circles, pools: pools(), listed, ...overrides });

const row = (entry: InferenceChainEntry, context = ctx()) => describeStackRow(entry, context, null);

const local: InferenceChainEntry = { slot: 'local' };
const openrouter: InferenceChainEntry = { slot: 'openrouter' };
const catalog: InferenceChainEntry = { slot: 'provider:huggingface' };
const peer: InferenceChainEntry = { slot: 'peer', modelId: 'qwen3-8b', peer: { circleId: CIRCLE, providerId: BO } };
const confidential: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };

describe('stack rows lead with the model and name the route (inference stack spec decision 2)', () => {
  it('names each route in its pill, with the zone boundaryZones gives it', () => {
    expect(row(local).pill).toMatchObject({ label: 'On this Mac', zone: 'inside', onThisMac: true });
    expect(row(openrouter).pill).toMatchObject({ label: 'OpenRouter', zone: 'outside', onThisMac: false });
    expect(row(catalog).pill).toMatchObject({ label: 'Hugging Face', zone: 'outside' });
    expect(row(peer).pill).toMatchObject({ label: 'Bo', zone: 'outside', member: { name: 'Bo', identity: BO } });
    expect(row(confidential).pill).toMatchObject({ label: 'Confidential · 2 providers', zone: 'edge', onThisMac: false });
  });

  it('puts a local server Boundary can’t place on this Mac outside', () => {
    const elsewhere = { ...slots, local: { ...slots.local!, endpointUrl: 'http://192.168.1.20:1234/v1' } };
    expect(row(local, ctx({ slots: elsewhere })).pill).toMatchObject({ label: 'On another machine', zone: 'outside' });
  });

  it('leads with the model’s name and gives its context and tools where known', () => {
    expect(row(local)).toMatchObject({ name: 'gemma-4-12b', meta: 'Context not known' });
    expect(row(openrouter)).toMatchObject({ name: 'DeepSeek V4.1 Flash', meta: '131K context' });
    expect(row(catalog).name).toBe('Qwen/Qwen3-8B');
    expect(row(peer)).toMatchObject({ name: 'qwen3-8b', meta: '33K context · Tools' });
    expect(row(confidential)).toMatchObject({ name: 'Qwen 3.8 27B', meta: '131K context' });
    expect(describeStackRow(local, ctx(), { entry: local, key: 'local:', stale: null, private: true, privateCut: false, contextLength: 8_192 }).meta).toBe(
      '8.2K context'
    );
  });

  it('says a confidential model takes tools when a serving provider’s tool test passed', () => {
    const tested = pools();
    tested.providers = tested.providers.map((provider) => ({
      ...provider,
      live: { ...(provider.live ?? ({} as NonNullable<ConfidentialProviderView['live']>)), toolsWork: provider.id === 'near' },
    }));
    expect(row(confidential, ctx({ pools: tested })).meta).toBe('131K context · Tools');
  });

  it('agrees with the composer zone line on every route', () => {
    for (const entry of [local, openrouter, catalog, peer, confidential]) {
      const words = wordsZones([entry], { ...ctx(), poolFloor: 'B' }, null);
      expect(row(entry).pill.zone, entry.slot).toBe(words?.next.zone);
    }
  });
});

describe('a confidential row shows the lowest level it may use (spec decision 3)', () => {
  it('is at the edge while a level B provider is added, and inside once it’s removed (criterion 3)', () => {
    expect(row(confidential, ctx({ pools: pools() })).pill.zone).toBe('edge');
    const removed = row(confidential, ctx({ pools: pools({ premAdded: false }) }));
    expect(removed.pill).toMatchObject({ zone: 'inside', label: 'Confidential · 1 provider' });
  });

  it('draws the ring dashed, then closed, when the only level B provider is removed', () => {
    const { rerender } = render(<RoutePillView pill={row(confidential, ctx({ pools: pools() })).pill} />);
    const ring = () => screen.getByRole('img');
    expect(ring().getAttribute('aria-label')).toBe('At the edge');
    expect(ring().querySelector('circle')?.getAttribute('stroke-dasharray')).toBeTruthy();
    rerender(<RoutePillView pill={row(confidential, ctx({ pools: pools({ premAdded: false }) })).pill} />);
    expect(ring().getAttribute('aria-label')).toBe('Inside');
    expect(ring().querySelector('circle')?.getAttribute('stroke-dasharray')).toBeNull();
  });

  it('goes inside when the only level B provider is excluded for this model, and only for it', () => {
    const excluded = { ...pools(), excluded: { qwen: ['prem'] } };
    expect(row(confidential, ctx({ pools: excluded })).pill).toMatchObject({ zone: 'inside', label: 'Confidential · 1 provider' });
    const otherModel = { ...pools(), excluded: { dsflash: ['prem'] } };
    expect(row(confidential, ctx({ pools: otherModel })).pill).toMatchObject({ zone: 'edge', label: 'Confidential · 2 providers' });
  });

  it('leaves out a level B provider below a level A floor', () => {
    expect(row(confidential, ctx({ pools: pools({ floor: 'A' }) })).pill.zone).toBe('inside');
  });

  it('counts no providers when none is added, at the floor’s zone', () => {
    const none = pools({ premAdded: false });
    none.providers = none.providers.map((provider) => ({ ...provider, added: false }));
    expect(row(confidential, ctx({ pools: none })).pill).toMatchObject({ label: 'Confidential · no providers', zone: 'edge' });
  });

  it('draws outside like any other zone, with no warning class', () => {
    const { container } = render(<RoutePillView pill={row(openrouter).pill} />);
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Outside');
    expect(container.querySelector('.is-warn')).toBeNull();
  });

  it('leads a member’s pill with their avatar', () => {
    const { container } = render(<RoutePillView pill={row(peer).pill} />);
    expect(container.querySelector('.wb-inf-pill .wb-circle-avatar')?.textContent).toBe('BO');
    expect(container.textContent).toContain('Bo');
  });
});

describe('the cost of a turn (spec decision 9)', () => {
  it('shows Free on this Mac', () => {
    expect(row(local).cost).toBe('Free');
  });

  it('prices a listed model with the default turn, cached input at the input price', () => {
    // 75,000 in at $1/M (cached at the same rate) + 2,500 out at $4/M = $0.085.
    expect(row(openrouter).cost).toBe('About $0.085 a turn');
  });

  it('shows no figure when the listing has no price, or only half of one', () => {
    expect(row(catalog).cost).toBeNull();
    const half = { openrouter: [{ ...listed!.openrouter![0], pricing: { promptPerToken: '0.000001' } }] };
    expect(row(openrouter, ctx({ listed: half })).cost).toBeNull();
    expect(row(openrouter, ctx({ listed: {} })).cost).toBeNull();
  });

  it('uses the confidential ranking’s next provider, and nothing before the ranking arrives', () => {
    expect(row(confidential).cost).toBe('About $0.012 a turn');
    expect(row(confidential, ctx({ pools: { ...pools(), rankings: {} } })).cost).toBeNull();
  });

  it('shows no price for a member’s model', () => {
    expect(row(peer).cost).toBeNull();
  });

  it('words tiny and zero costs', () => {
    expect(turnCostText(0)).toBe('Free');
    expect(turnCostText(0.0004)).toBe('Under $0.001 a turn');
    expect(turnCostText(0.25)).toBe('About $0.25 a turn');
  });
});
