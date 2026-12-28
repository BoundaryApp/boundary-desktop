import '../../../__tests__/asMac';
import { describe, expect, it } from 'vitest';
import type { CirclesState } from '../../../../../packages/circles/src/shared/types';
import type { ConfidentialState, PoolRanking } from '../../../../shared/types/confidentialState';
import type { InferenceChainEntry } from '../../../../shared/types/inferenceChain';
import { BO, CIRCLE_KEY, ME, circleOffer, circleSnapshot, runningCircles } from '../../../__tests__/circleFixtures';
import { QWEN_RANKING, poolState } from '../../../__tests__/confidentialFixtures';
import type { ChainContext } from '../entries';
import { alsoAvailable, filterModels, findModel, initialRoute, modelOptions, recommendedRoute, switchRefusal, type ModelOption } from '../models';
import { levelRefuses, replaceEntry } from '../stack';

/** Bo shares `qwen`, the catalog's canonical id, and `llama-3`, which nothing else serves. */
function circles(trusted = true): CirclesState {
  return runningCircles({
    providers: { [BO]: { private: false, trusted } },
    circles: [
      circleSnapshot({
        offers: [
          circleOffer({
            models: [
              { id: 'qwen', tools: true, contextLength: 32_768 },
              { id: 'llama-3', tools: false, contextLength: 8_192 },
            ],
          }),
        ],
      }),
    ],
  });
}

const slots: ChainContext['slots'] = {
  local: { configured: true, modelId: 'qwen', endpointUrl: 'http://127.0.0.1:1234/v1' },
  openrouter: { configured: true, modelId: 'qwen/qwen3.8-27b' },
  'provider:huggingface': { configured: true, modelId: 'Qwen/Qwen3-8B' },
};

/** A ranking where nobody serves the model now. */
const NOBODY: PoolRanking = { floor: 'B', serving: [], excluded: [] };

const state = poolState() as Extract<ConfidentialState, { enabled: true }>;
const pools = { models: state.models, providers: state.providers, rankings: { qwen: QWEN_RANKING, dsflash: NOBODY }, floor: 'B' as const };

const ctx = (overrides: Partial<ChainContext> = {}): ChainContext => ({ slots, circles: circles(), pools, ...overrides });

const byName = (models: ModelOption[], name: string) => models.find((model) => model.name === name)!;
const labels = (model: ModelOption) => model.routes.map((route) => route.row.pill.label);

describe('the Models tab lists each model once (inference stack spec decision 6)', () => {
  it('joins routes that name the same id, and keeps ids the catalog doesn’t map apart', () => {
    const models = modelOptions([], ctx());
    // Local, Bo and the pool all name `qwen`, the catalog's canonical id, so they're one model
    // with the catalog's name. OpenRouter's and Hugging Face's ids aren't mapped to it.
    expect(labels(byName(models, 'Qwen 3.8 27B'))).toEqual(['On this Mac', 'Bo', 'Confidential · 2 providers']);
    expect(models.map((model) => model.id)).toEqual(
      expect.arrayContaining(['qwen/qwen3.8-27b', 'Qwen/Qwen3-8B', 'llama-3', 'dsflash'])
    );
    expect(models.filter((model) => model.id === 'qwen')).toHaveLength(1);
    expect(byName(models, 'DeepSeek V4.1 Flash').routes).toHaveLength(1);
  });

  it('gives each route its zone and cost of a turn', () => {
    const qwen = byName(modelOptions([], ctx()), 'Qwen 3.8 27B');
    expect(qwen.routes.map((route) => [route.kind, route.row.pill.zone, route.row.cost])).toEqual([
      ['local', 'inside', 'Free'],
      ['peer', 'outside', null],
      ['confidential', 'edge', 'About $0.012 a turn'],
    ]);
  });

  it('marks a model in the stack, by the route the stack holds', () => {
    const list: InferenceChainEntry[] = [{ slot: 'openrouter' }, { slot: 'confidential', modelId: 'qwen' }];
    const models = modelOptions(list, ctx());
    expect(byName(models, 'qwen/qwen3.8-27b').inStack).toBe(true);
    const qwen = byName(models, 'Qwen 3.8 27B');
    expect(qwen.inStack).toBe(true);
    expect(qwen.routes.map((route) => route.inStack)).toEqual([false, false, true]);
    expect(byName(models, 'llama-3').inStack).toBe(false);
  });

  it('leaves out models the user shares themselves', () => {
    const mine = circleOffer({ identity: ME, isMine: true, models: [{ id: 'mine', tools: false }] });
    const theirs = circleOffer({ models: [{ id: 'llama-3', tools: false }] });
    const sharing = runningCircles({ circles: [circleSnapshot({ offers: [mine, theirs] })] });
    expect(modelOptions([], ctx({ slots: {}, circles: sharing, pools: undefined })).map((model) => model.id)).toEqual(['llama-3']);
  });

  it('lists confidential routes only when pools are on', () => {
    const kinds = (models: ModelOption[]) => models.flatMap((model) => model.routes.map((route) => route.kind));
    expect(kinds(modelOptions([], ctx()))).toContain('confidential');
    expect(kinds(modelOptions([], ctx({ pools: undefined })))).not.toContain('confidential');
  });

  it('narrows by where a route runs and by name', () => {
    const models = modelOptions([], ctx());
    const names = (filter: Parameters<typeof filterModels>[1], query = '') =>
      filterModels(models, filter, query).map((model) => model.name);
    expect(names('local')).toEqual(['Qwen 3.8 27B']);
    expect(names('peer')).toEqual(['llama-3', 'Qwen 3.8 27B']);
    expect(names('confidential')).toEqual(['DeepSeek V4.1 Flash', 'Qwen 3.8 27B']);
    expect(names('cloud')).toEqual(['Qwen/Qwen3-8B', 'qwen/qwen3.8-27b']);
    expect(names('all', 'LLAMA')).toEqual(['llama-3']);
    expect(names('cloud', 'deepseek')).toEqual([]);
  });
});

describe('a cloud account adds every model it lists', () => {
  const listed: ChainContext['listed'] = {
    openrouter: [
      { id: 'qwen/qwen3.8-27b', displayName: 'Qwen 3.8 27B (OpenRouter)' },
      { id: 'mistral/small-4', displayName: 'Mistral Small 4' },
      { id: 'z-ai/glm-5', displayName: 'GLM 5' },
    ],
    'provider:huggingface': [{ id: 'qwen' }],
  };
  const openRouterRoutes = (models: ModelOption[]) =>
    models.flatMap((model) => model.routes.filter((route) => route.entry.slot === 'openrouter').map((route) => route.entry));

  it('lists each model once, the account’s own model by its slot alone', () => {
    const models = modelOptions([], ctx({ listed }));
    expect(openRouterRoutes(models)).toEqual(
      expect.arrayContaining([
        { slot: 'openrouter' },
        { slot: 'openrouter', modelId: 'mistral/small-4' },
        { slot: 'openrouter', modelId: 'z-ai/glm-5' },
      ])
    );
    expect(openRouterRoutes(models)).toHaveLength(3);
    expect(byName(models, 'Mistral Small 4').routes.map((route) => route.kind)).toEqual(['cloud']);
  });

  it('marks the account’s own model in the stack whether the entry names it or not', () => {
    for (const entry of [{ slot: 'openrouter' as const }, { slot: 'openrouter' as const, modelId: 'qwen/qwen3.8-27b' }]) {
      const models = modelOptions([entry], ctx({ listed }));
      expect(byName(models, 'Qwen 3.8 27B (OpenRouter)').inStack).toBe(true);
      expect(byName(models, 'Mistral Small 4').inStack).toBe(false);
    }
    const models = modelOptions([{ slot: 'openrouter', modelId: 'mistral/small-4' }], ctx({ listed }));
    expect(byName(models, 'Mistral Small 4').inStack).toBe(true);
    expect(byName(models, 'Qwen 3.8 27B (OpenRouter)').inStack).toBe(false);
  });

  it('joins a listed model to a confidential route with the same id', () => {
    const qwen = byName(modelOptions([], ctx({ listed })), 'Qwen 3.8 27B');
    expect(qwen.routes.map((route) => route.kind)).toEqual(['local', 'cloud', 'peer', 'confidential']);
  });

  it('shows only the account’s own model while its listing is unread', () => {
    const models = modelOptions([], ctx({ listed: {} }));
    expect(openRouterRoutes(models)).toEqual([{ slot: 'openrouter' }]);
  });

  it('offers another model of the same account under Also available', () => {
    const models = modelOptions([], ctx({ listed }));
    const others = alsoAvailable(models, { slot: 'openrouter', modelId: 'mistral/small-4' }, ctx({ listed }));
    expect(others).toEqual([]);
  });
});

describe('adding a model asks which route (inference stack spec decision 7)', () => {
  it('recommends the most inward route the user can use now', () => {
    const qwen = byName(modelOptions([], ctx()), 'Qwen 3.8 27B');
    expect(recommendedRoute(qwen)?.kind).toBe('local');
    // With the local server off this Mac, it's outside, and the pool at the edge is the most inward.
    const elsewhere = { ...slots, local: { ...slots.local!, endpointUrl: 'http://192.168.1.20:1234/v1' } };
    expect(recommendedRoute(byName(modelOptions([], ctx({ slots: elsewhere })), 'Qwen 3.8 27B'))?.kind).toBe('confidential');
  });

  it('gives a tie to the cheaper route', () => {
    const same = {
      openrouter: { configured: true, modelId: 'shared/model' },
      'provider:huggingface': { configured: true, modelId: 'shared/model' },
    };
    const price = (input: string) => [{ id: 'shared/model', pricing: { promptPerToken: input, completionPerToken: '0.000004' } }];
    const listed = { openrouter: price('0.000002'), 'provider:huggingface': price('0.000001') };
    const model = byName(modelOptions([], ctx({ slots: same, listed })), 'shared/model');
    expect(model.routes.map((route) => route.row.pill.zone)).toEqual(['outside', 'outside']);
    expect(recommendedRoute(model)?.entry).toEqual({ slot: 'provider:huggingface' });
    expect(initialRoute(model).entry).toEqual({ slot: 'provider:huggingface' });
  });

  it('passes over a route that can’t be used now, and won’t add an untrusted member’s model', () => {
    const untrusted = modelOptions([], ctx({ slots: {}, circles: circles(false) }));
    const llama = byName(untrusted, 'llama-3');
    expect(llama.routes[0]).toMatchObject({
      usable: false,
      blocked: 'Trust Bo on the Sharing tab first',
      detail: expect.stringMatching(/Can’t be used until you trust Bo/),
    });
    expect(recommendedRoute(llama)).toBeNull();
    // The pool serves qwen; Bo's untrusted copy is outside anyway, and can't be recommended.
    expect(recommendedRoute(byName(untrusted, 'Qwen 3.8 27B'))?.kind).toBe('confidential');
    // A pool nobody serves now is still listed and can still be added; the router skips it.
    const dsflash = byName(untrusted, 'DeepSeek V4.1 Flash');
    expect(recommendedRoute(dsflash)).toBeNull();
    expect(initialRoute(dsflash)).toMatchObject({ kind: 'confidential', blocked: null });
  });
});

describe('a row can change route in place (inference stack spec decision 8)', () => {
  const pool: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };
  const bo: InferenceChainEntry = { slot: 'peer', modelId: 'qwen', peer: { circleId: CIRCLE_KEY, providerId: BO } };

  it('lists the model’s other routes, not the row’s own', () => {
    const list: InferenceChainEntry[] = [{ slot: 'local' }, pool];
    const models = modelOptions(list, ctx());
    expect(alsoAvailable(models, pool, ctx()).map((route) => route.row.pill.label)).toEqual(['On this Mac', 'Bo']);
    expect(alsoAvailable(models, { slot: 'local' }, ctx()).map((route) => route.row.pill.label)).toEqual([
      'Bo',
      'Confidential · 2 providers',
    ]);
    // Ids the catalog doesn't map have no other route.
    expect(alsoAvailable(models, { slot: 'openrouter' }, ctx())).toEqual([]);
  });

  it('refuses an untrusted member, a route already in the stack, and a list the level refuses', () => {
    const list: InferenceChainEntry[] = [{ slot: 'local' }, pool];
    const route = (models: ModelOption[], entry: InferenceChainEntry, label: string) =>
      alsoAvailable(models, entry, ctx()).find((option) => option.row.pill.label === label)!;

    const untrusted = modelOptions(list, ctx({ circles: circles(false) }));
    expect(switchRefusal(route(untrusted, pool, 'Bo'), list, 1)).toBe('Trust Bo on the Sharing tab first');

    const models = modelOptions(list, ctx());
    expect(switchRefusal(route(models, pool, 'Bo'), list, 1)).toBeNull();
    expect(switchRefusal(route(models, pool, 'On this Mac'), list, 1)).toBe('Already in your stack');

    // A project's stack can't start with a member's model or a pool.
    const level = (next: InferenceChainEntry[]) => levelRefuses(next, { privacyLocked: false });
    expect(switchRefusal(route(models, { slot: 'local' }, 'Bo'), list, 0, level)).toMatch(/can’t come first/);
    expect(switchRefusal(route(models, pool, 'Bo'), list, 1, level)).toBeNull();
    expect(alsoAvailable(models, bo, ctx())).toHaveLength(2);
  });
});

describe('the catalog’s aliases join a model’s routes (ADR 0083 decision 4)', () => {
  const ALIAS = 'qwen/qwen3.8-27b';
  const aliased = { ...pools, models: [{ id: 'qwen', name: 'Qwen 3.8 27B', aliases: [ALIAS] }, state.models[1]!] };
  const withAliases = (overrides: Partial<ChainContext> = {}) => ctx({ pools: aliased, ...overrides });
  const pool: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };

  it('lists one row for the canonical id and its aliases, under the catalog’s name', () => {
    const models = modelOptions([], withAliases());
    const qwen = byName(models, 'Qwen 3.8 27B');
    expect(qwen.id).toBe('qwen');
    expect(qwen.routes.map((route) => route.kind)).toEqual(['local', 'cloud', 'peer', 'confidential']);
    expect(models.some((model) => model.id === ALIAS)).toBe(false);
  });

  it('keeps every id that isn’t listed as its own model', () => {
    const near = ['Qwen/Qwen3.8-27B', `${ALIAS}:free`, `${ALIAS}:tee`, `${ALIAS}-abliterated`, 'qwen3.8-27b', 'qwen/qwen3.8-27b-1214'];
    const listed = { openrouter: near.map((id) => ({ id })) };
    const models = modelOptions([], withAliases({ listed }));
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining(near));
    expect(byName(models, 'Qwen 3.8 27B').routes.filter((route) => route.kind === 'cloud')).toHaveLength(1);
  });

  it('offers the confidential route for a cloud row and the cloud route for a confidential one', () => {
    const cloud: InferenceChainEntry = { slot: 'openrouter', modelId: ALIAS };
    const list: InferenceChainEntry[] = [{ slot: 'provider:huggingface' }, cloud];
    const models = modelOptions(list, withAliases());
    const confidential = alsoAvailable(models, cloud, withAliases()).find((route) => route.kind === 'confidential')!;
    // The swap keeps the place and stores the route's own id.
    expect(replaceEntry(list, 1, confidential.entry)).toEqual([{ slot: 'provider:huggingface' }, pool]);
    const back = alsoAvailable(modelOptions([pool], withAliases()), pool, withAliases()).find((route) => route.kind === 'cloud')!;
    expect(back.entry).toEqual({ slot: 'openrouter' });
    expect(back.modelId).toBe(ALIAS);
  });

  it('keeps a level’s rule that a confidential route can’t come first', () => {
    const list: InferenceChainEntry[] = [{ slot: 'openrouter' }];
    const route = alsoAvailable(modelOptions(list, withAliases()), list[0]!, withAliases()).find((r) => r.kind === 'confidential')!;
    expect(switchRefusal(route, list, 0, (next) => levelRefuses(next, { privacyLocked: false }))).toMatch(/can’t come first/);
  });

  it('marks only the route the stack holds', () => {
    const qwen = byName(modelOptions([{ slot: 'openrouter' }], withAliases()), 'Qwen 3.8 27B');
    expect(qwen.inStack).toBe(true);
    expect(qwen.routes.filter((route) => route.inStack).map((route) => route.kind)).toEqual(['cloud']);
  });

  it('is found by any of its routes’ ids', () => {
    const models = modelOptions([], withAliases());
    expect(filterModels(models, 'all', 'QWEN/qwen3.8').map((model) => model.id)).toEqual(['qwen']);
    expect(findModel(models, ALIAS)?.id).toBe('qwen');
    expect(findModel(models, 'qwen')?.id).toBe('qwen');
    expect(findModel(models, 'qwen/other')).toBeNull();
    expect(findModel(models, null)).toBeNull();
  });
});
