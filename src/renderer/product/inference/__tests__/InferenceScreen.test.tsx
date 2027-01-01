import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CirclesState } from '../../../../../packages/circles/src/shared/types';
import type { InferenceStack, InferenceStackEntry } from '../../../../shared/types/inferenceChain';
import { localDay } from '../../../../shared/utils/localDay';
import { CIRCLE_KEY as CIRCLE, circleOffer, circleSharing, circleSnapshot, runningCircles } from '../../../__tests__/circleFixtures';
import { excludingPoolBridge, poolBridge, poolState } from '../../../__tests__/confidentialFixtures';
import { installElectronAPI, stubElectronAPI } from '../../../__tests__/electronApiFake';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import { InferenceScreen } from '../InferenceScreen';
import { LevelStackSheet } from '../LevelStackSheet';
import { forgetListedModels } from '../useListedModels';

const MAYA = 'b'.repeat(64);
const maya = { slot: 'peer' as const, modelId: 'qwen3-32b', peer: { circleId: CIRCLE, providerId: MAYA } };
const MAYA_KEY = `peer:${CIRCLE}:${MAYA}:qwen3-32b`;

function circles(trusted: boolean): CirclesState {
  const offer = circleOffer({ identity: MAYA, name: 'Maya', models: [{ id: 'qwen3-32b', tools: true, contextLength: 32_768 }] });
  return runningCircles({
    providers: { [MAYA]: { private: false, trusted } },
    circles: [circleSnapshot({ name: 'Book club', offers: [offer] })],
  });
}

const slots = {
  local: { configured: true, modelId: 'qwen3-8b', provider: 'local', health: 'reachable' },
  openrouter: { configured: true, modelId: 'anthropic/claude', provider: 'openrouter', health: 'reachable' },
};
const status = {
  configured: true,
  encryptionAvailable: true,
  appDefault: 'local',
  appFallbacks: [maya, { slot: 'openrouter' }],
  slots,
};

function stack(untrusted: boolean): InferenceStack {
  return {
    entries: [
      { entry: { slot: 'local' }, key: 'local:', stale: null, private: true, privateCut: false, contextLength: 8_192 },
      {
        entry: maya,
        key: MAYA_KEY,
        stale: untrusted ? 'provider-untrusted' : null,
        private: false,
        privateCut: true,
        contextLength: 32_768,
      },
      { entry: { slot: 'openrouter' }, key: 'openrouter:', stale: null, private: false, privateCut: true, contextLength: 200_000 },
    ],
    contextLength: 8_192,
    noPrivate: false,
  };
}

let api: ReturnType<typeof stubElectronAPI>;

function setUp({ untrusted = false, fallbacks = status.appFallbacks as unknown[] } = {}) {
  forgetListedModels();
  // A fresh bridge each test: the pool tests add a `confidential` namespace the others must not see.
  installElectronAPI();
  api = stubElectronAPI({
    onboarding: {
      getStatus: vi.fn().mockResolvedValue({ ...status, appFallbacks: fallbacks }),
      describeAppStack: vi.fn().mockResolvedValue(stack(untrusted)),
      setAppFallbacks: vi.fn().mockResolvedValue({ success: true, status }),
      setAppDefault: vi.fn().mockResolvedValue({ success: true, status }),
      setAppSharedModel: vi.fn().mockResolvedValue({ success: true, status }),
      listConfiguredEndpointModels: vi.fn().mockResolvedValue({ success: true, models: [] }),
    },
    circles: {
      getState: vi.fn().mockResolvedValue(circles(!untrusted)),
      setProviderSettings: vi.fn().mockResolvedValue({ success: true, state: circles(true) }),
    },
  });
}

const rungs = () => within(screen.getByRole('list', { name: 'Model stack, first to last' })).getAllByRole('listitem');

/** Sharing shows once Circles have loaded, so it's found rather than got. */
async function openSharing() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Sharing' }));
}

const selectedTab = () => screen.getByRole('tab', { selected: true }).textContent;

describe('Inference', () => {
  beforeEach(() => resetIpcStoresForTests());
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('draws the stack in order, with where private projects stop and the context limit', async () => {
    setUp();
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    expect(rungs().map((row) => row.querySelector('b')?.textContent)).toEqual([
      'qwen3-8b',
      'qwen3-32b',
      'anthropic/claude',
    ]);
    // The line sits after the last entry a private project may use.
    expect(within(rungs()[0]).getByText('Private projects stop here')).toBeTruthy();
    expect(screen.getAllByText('Private projects stop here')).toHaveLength(1);
    expect(screen.getByText(/Replies are limited to 8.2K of context/)).toBeTruthy();
  });

  it('gives each row a route pill with its zone ring and the cost of a turn', async () => {
    setUp();
    api.onboarding.listConfiguredEndpointModels.mockResolvedValue({
      success: true,
      models: [{ id: 'anthropic/claude', displayName: 'Claude', pricing: { promptPerToken: '0.000003', completionPerToken: '0.000015' } }],
    });
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    const pill = (index: number) => rungs()[index].querySelector('.wb-inf-pill');
    // No endpoint is stored for Local here, so Boundary can't place it on this Mac.
    expect(pill(0)?.textContent).toBe('On another machine');
    expect(within(pill(1) as HTMLElement).getByRole('img', { name: 'Outside' })).toBeTruthy();
    expect(pill(1)?.querySelector('.wb-circle-avatar')).toBeTruthy();
    expect(pill(1)?.textContent).toContain('Maya');
    expect(within(rungs()[1]).getByText('33K context · Tools')).toBeTruthy();
    expect(within(rungs()[0]).getByText('Free')).toBeTruthy();
    // 75,000 in at $3/M + 2,500 out at $15/M, from OpenRouter's listing.
    expect(await within(rungs()[2]).findByText('About $0.26 a turn')).toBeTruthy();
    expect(rungs()[2].querySelector('.wb-inf-open b')?.textContent).toBe('Claude');
    expect(api.onboarding.listConfiguredEndpointModels).toHaveBeenCalledWith({ slot: 'openrouter' });
    expect(screen.queryByText('Ready')).toBeNull();
  });

  it('keeps a skipped row’s fix and reason in place of the cost', async () => {
    setUp({ untrusted: true });
    render(<InferenceScreen />);
    const fix = await screen.findByRole('button', { name: 'Trust Maya' });
    const row = fix.closest('li')!;
    expect(row.querySelector('.wb-inf-cost')).toBeNull();
    expect(row.querySelector('.wb-inf-pill')?.textContent).toContain('Maya');
    expect(row.textContent).toContain('Skipped until you trust Maya in Inference.');
  });

  it('saves the fallbacks alone when the first model stays, and switches when it changes', async () => {
    setUp();
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: /Move anthropic\/claude up/ }));
    await waitFor(() =>
      expect(api.onboarding.setAppFallbacks).toHaveBeenCalledWith({ fallbacks: [{ slot: 'openrouter' }, maya] })
    );
    expect(api.onboarding.setAppDefault).not.toHaveBeenCalled();

    // The arrows stay locked until the first save has taken main's answer; a click before that
    // lands on a disabled button and is dropped.
    const moveMaya = screen.getByRole('button', { name: /Move qwen3-32b up/ });
    await waitFor(() => expect(moveMaya).toHaveProperty('disabled', false));
    fireEvent.click(moveMaya);
    await waitFor(() => expect(api.onboarding.setAppSharedModel).toHaveBeenCalledWith({ entry: maya }));
    await waitFor(() =>
      expect(api.onboarding.setAppFallbacks).toHaveBeenLastCalledWith({ fallbacks: [{ slot: 'local' }, { slot: 'openrouter' }] })
    );
    // The switch goes first, so the fallbacks are saved after it.
    const switched = vi.mocked(api.onboarding.setAppSharedModel).mock.invocationCallOrder[0];
    expect(vi.mocked(api.onboarding.setAppFallbacks).mock.invocationCallOrder.at(-1)).toBeGreaterThan(switched);
  });

  it('leaves the stack alone when the switch fails', async () => {
    setUp();
    vi.mocked(api.onboarding.setAppSharedModel).mockResolvedValueOnce({ success: false, error: 'Maya is offline.', status } as never);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: /Move qwen3-32b up/ }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Maya is offline.');
    expect(api.onboarding.setAppFallbacks).not.toHaveBeenCalled();
  });

  it('runs a request through the stack without sending it', async () => {
    setUp({ untrusted: true });
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('status').textContent).toMatch(/Answered by .*qwen3-8b.*Nothing was sent/);

    fireEvent.click(screen.getByRole('checkbox', { name: 'From a private project' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('status').textContent).toMatch(/Answered by .*qwen3-8b/);
    expect(api.onboarding.sendLlmTestMessage).not.toHaveBeenCalled();
  });

  it('opens Models from Add model and adds the chosen model at the end of the stack', async () => {
    setUp({ fallbacks: [] });
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    expect(selectedTab()).toBe('Models');
    // The inspector stays closed until a model is selected (ADR 0069).
    expect(screen.queryByRole('complementary', { name: 'Model details' })).toBeNull();
    const list = within(screen.getByRole('list', { name: 'Models you can add' }));
    fireEvent.click(list.getByText('anthropic/claude').closest('button')!);
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    // One route: shown without a choice.
    expect(side.getByText('Available through')).toBeTruthy();
    expect(side.queryByRole('radiogroup')).toBeNull();
    fireEvent.click(side.getByRole('button', { name: 'Add to stack' }));
    await waitFor(() => expect(api.onboarding.setAppFallbacks).toHaveBeenCalledWith({ fallbacks: [{ slot: 'openrouter' }] }));
    expect(api.onboarding.setAppDefault).not.toHaveBeenCalled();
    expect(selectedTab()).toBe('Stack');
  });

  it('lists every model an account offers and adds one by its own id', async () => {
    setUp({ fallbacks: [] });
    api.onboarding.listConfiguredEndpointModels.mockResolvedValue({
      success: true,
      models: [{ id: 'anthropic/claude' }, { id: 'mistral/small-4', displayName: 'Mistral Small 4' }, { id: 'z-ai/glm-5' }],
    });
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(1));
    fireEvent.click(screen.getByRole('tab', { name: 'Models' }));
    const list = within(screen.getByRole('list', { name: 'Models you can add' }));
    fireEvent.click((await list.findByText('Mistral Small 4')).closest('button')!);
    expect(list.getByText('z-ai/glm-5')).toBeTruthy();
    expect(list.getByText('anthropic/claude')).toBeTruthy();
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    fireEvent.click(side.getByRole('button', { name: 'Add to stack' }));
    await waitFor(() =>
      expect(api.onboarding.setAppFallbacks).toHaveBeenCalledWith({ fallbacks: [{ slot: 'openrouter', modelId: 'mistral/small-4' }] })
    );
  });

  it('lists each model once with a pill per route, and says which are in the stack', async () => {
    setUp();
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    fireEvent.click(screen.getByRole('tab', { name: 'Models' }));
    const rows = await within(screen.getByRole('list', { name: 'Models you can add' })).findAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('b')?.textContent)).toEqual(['anthropic/claude', 'qwen3-32b', 'qwen3-8b']);
    for (const row of rows) {
      expect(row.querySelectorAll('.wb-inf-pill')).toHaveLength(1);
      expect(within(row).getByText('In stack')).toBeTruthy();
    }
    expect(within(rows[1]!).getByText('Maya')).toBeTruthy();
    expect(screen.getByText(/Connecting an account or joining a Circle adds models here and doesn’t change your stack/)).toBeTruthy();
  });

  it('narrows Models with the filter chips and the search', async () => {
    setUp();
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    fireEvent.click(screen.getByRole('tab', { name: 'Models' }));
    const names = () =>
      [...(screen.queryByRole('list', { name: 'Models you can add' })?.querySelectorAll('li b') ?? [])].map((b) => b.textContent);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getByRole('radio', { name: 'Circles' }));
    expect(names()).toEqual(['qwen3-32b']);
    fireEvent.click(screen.getByRole('radio', { name: 'Cloud' }));
    expect(names()).toEqual(['anthropic/claude']);
    fireEvent.click(screen.getByRole('radio', { name: 'All' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search models' }), { target: { value: 'QWEN' } });
    expect(names()).toEqual(['qwen3-32b', 'qwen3-8b']);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search models' }), { target: { value: 'gemini' } });
    expect(screen.getByText(/No model matches/)).toBeTruthy();
  });

  it('offers the fix on the entry that needs it', async () => {
    setUp({ untrusted: true });
    render(<InferenceScreen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Trust Maya' }));
    expect(api.circles.setProviderSettings).toHaveBeenCalledWith({ identity: MAYA, private: false, trusted: true });
  });

  it('says a skipped rung’s reason once, in its status', async () => {
    setUp();
    const paused = circles(true);
    paused.snapshot.circles[0]!.offers[0]!.available = false;
    api.circles.getState.mockResolvedValue(paused);
    const withdrawn = stack(false);
    withdrawn.entries[1] = { ...withdrawn.entries[1]!, stale: 'offer-withdrawn' };
    api.onboarding.describeAppStack.mockResolvedValue(withdrawn);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()[1]?.textContent).toMatch(/Maya isn’t sharing now/));
    const text = rungs()[1]!.textContent ?? '';
    expect(text).toMatch(/Shared in Book club\. Skipped\./);
    expect(text).not.toMatch(/isn’t sharing it now/);
  });

  it('lists what each person shares, with their trust beside it', async () => {
    setUp();
    render(<InferenceScreen />);
    await openSharing();
    const person = await screen.findByRole('region', { name: 'Maya' });
    expect(within(person).getByText('In stack')).toBeTruthy();
    expect(within(person).queryByRole('button', { name: 'Add to stack' })).toBeNull();
    expect(within(person).getByRole('switch', { name: 'Trusted' })).toBeTruthy();
  });

  it('opens a person’s model on Models, under their name', async () => {
    setUp({ fallbacks: [{ slot: 'openrouter' }] });
    render(<InferenceScreen />);
    await openSharing();
    const person = await screen.findByRole('region', { name: 'Maya' });
    fireEvent.click(within(person).getByRole('button', { name: 'Show in Models' }));
    expect(selectedTab()).toBe('Models');
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    expect(side.getByRole('heading', { name: 'qwen3-32b' })).toBeTruthy();
    expect(side.getByText('Maya')).toBeTruthy();
    fireEvent.click(side.getByRole('button', { name: 'Add to stack' }));
    await waitFor(() =>
      expect(api.onboarding.setAppFallbacks).toHaveBeenCalledWith({ fallbacks: [{ slot: 'openrouter' }, maya] })
    );
  });

  it('says a connected person who paused sharing isn’t sharing now', async () => {
    setUp();
    const paused = circles(true);
    paused.snapshot.circles[0]!.offers[0]!.available = false;
    api.circles.getState.mockResolvedValue(paused);
    render(<InferenceScreen />);
    await openSharing();
    const person = await screen.findByRole('region', { name: 'Maya' });
    expect(within(person).getByText(/Offered in Book club · Not sharing now/)).toBeTruthy();
    expect(within(person).queryByText(/Online/)).toBeNull();
  });

  it('says a person who paused and then dropped is offline', async () => {
    setUp();
    const gone = circles(true);
    Object.assign(gone.snapshot.circles[0]!.offers[0]!, { available: false, online: false });
    api.circles.getState.mockResolvedValue(gone);
    render(<InferenceScreen />);
    await openSharing();
    const person = await screen.findByRole('region', { name: 'Maya' });
    expect(within(person).getByText(/Offered in Book club · Offline/)).toBeTruthy();
  });

  it('says what the user used of a person’s models today', async () => {
    setUp();
    api.circles.getState.mockResolvedValue({
      ...circles(true),
      used: { day: localDay(new Date()), counts: { [MAYA]: { requests: 3, tokens: 4200 } } },
    });
    render(<InferenceScreen />);
    await openSharing();
    const person = await screen.findByRole('region', { name: 'Maya' });
    expect(await within(person).findByText('You used 3 requests and 4.2K tokens today.')).toBeTruthy();
  });
});

const pool = { slot: 'confidential' as const, modelId: 'qwen' };
const POOL_KEY = 'confidential:qwen';

function poolStack(stale: InferenceStackEntry['stale'] = null): InferenceStack {
  const [local] = stack(false).entries;
  return {
    entries: [local, { entry: pool, key: POOL_KEY, stale, private: false, privateCut: true }],
    noPrivate: false,
  };
}

function setUpPools(fallbacks: unknown[]) {
  setUp({ fallbacks });
  api.onboarding.describeAppStack.mockResolvedValue(fallbacks.length ? poolStack() : { ...poolStack(), entries: poolStack().entries.slice(0, 1) });
  stubElectronAPI({ confidential: poolBridge() });
}

describe('Inference with confidential pools', () => {
  beforeEach(() => resetIpcStoresForTests());
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('adds a pool from Models under the local model', async () => {
    setUpPools([]);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    const list = within(screen.getByRole('list', { name: 'Models you can add' }));
    const row = (await list.findByText('Qwen 3.8 27B')).closest('li')!;
    expect(within(row).getByText('Confidential · 2 providers')).toBeTruthy();
    await waitFor(() => expect(within(row).getByText('About $0.012 a turn')).toBeTruthy());
    fireEvent.click(row.querySelector('button')!);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Model details' })).getByRole('button', { name: 'Add to stack' }));
    await waitFor(() => expect(api.onboarding.setAppFallbacks).toHaveBeenCalledWith({ fallbacks: [pool] }));
    expect(api.onboarding.setAppDefault).not.toHaveBeenCalled();
  });

  it('preselects the most inward route a model has and marks it', async () => {
    setUpPools([]);
    // Maya shares `qwen` too: the same id as the catalog's model, so it's one model with two routes.
    const both = circles(true);
    both.snapshot.circles[0]!.offers[0]!.models.push({ id: 'qwen', tools: true, contextLength: 32_768 });
    api.circles.getState.mockResolvedValue(both);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(1));
    fireEvent.click(screen.getByRole('tab', { name: 'Models' }));
    const row = (await screen.findByText('Qwen 3.8 27B')).closest('li')!;
    await waitFor(() => expect(row.querySelectorAll('.wb-inf-pill')).toHaveLength(2));
    fireEvent.click(row.querySelector('button')!);
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    const choices = side.getAllByRole('radio');
    expect(choices).toHaveLength(2);
    // The pool is at the edge, Maya outside: the pool is chosen and marked.
    const confidential = choices.find((choice) => choice.closest('label')?.textContent?.includes('Confidential'))!;
    expect((confidential as HTMLInputElement).checked).toBe(true);
    expect(within(confidential.closest('label')!).getByText('Most private you can use')).toBeTruthy();
    const viaMaya = choices.find((choice) => choice !== confidential)!;
    fireEvent.click(viaMaya);
    fireEvent.click(side.getByRole('button', { name: 'Add to stack' }));
    await waitFor(() =>
      expect(api.onboarding.setAppFallbacks).toHaveBeenCalledWith({
        fallbacks: [{ slot: 'peer', modelId: 'qwen', peer: { circleId: CIRCLE, providerId: MAYA } }],
      })
    );
  });

  it('opens the pool’s side panel from its rung', async () => {
    setUpPools([pool]);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(2));
    const rung = rungs()[1];
    // One row for the model, its providers counted in the pill, the next turn's cost under it.
    await waitFor(() => expect(within(rung).getByText('About $0.012 a turn')).toBeTruthy());
    expect(rung.querySelector('.wb-inf-open b')?.textContent).toBe('Qwen 3.8 27B');
    expect(within(rung).getByText('Confidential · 2 providers')).toBeTruthy();
    expect(within(rung).getByText(/^131(\.1)?K context$/)).toBeTruthy();
    expect(rung.textContent).not.toMatch(/pool/i);
    expect(rung.querySelector('.is-warn')).toBeNull();
    fireEvent.click(rung.querySelector<HTMLButtonElement>('.wb-inf-open')!);
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    expect(await side.findByRole('list', { name: 'Who serves it' })).toBeTruthy();
    expect(side.getByText('Not added. Pools only use providers you add.')).toBeTruthy();
    expect(side.queryByRole('button', { name: 'Test' })).toBeNull();
    expect(side.getByRole('button', { name: 'Remove from stack' })).toBeTruthy();
    // Full width in the stack sheet, as the Test button above it; .wb-inf sizes both to their label here.
    expect(side.getByRole('button', { name: 'Remove from stack' }).className).toContain('is-block');
  });

  it('excludes a provider for the model from its panel, and Pool settings includes it again', async () => {
    setUpPools([pool]);
    stubElectronAPI({ confidential: excludingPoolBridge() });
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(2));
    await waitFor(() => expect(within(rungs()[1]).getByText('About $0.012 a turn')).toBeTruthy());
    fireEvent.click(rungs()[1].querySelector<HTMLButtonElement>('.wb-inf-open')!);
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    fireEvent.click(await side.findByRole('switch', { name: 'Use NEAR AI Cloud for Qwen 3.8 27B' }));
    // The row's provider count and cost follow: Prem alone serves it now.
    await waitFor(() => expect(within(rungs()[1]).getByText('Confidential · 1 provider')).toBeTruthy());
    await waitFor(() => expect(within(rungs()[1]).getByText('About $0.015 a turn')).toBeTruthy());
    expect(side.getByText('Excluded for this model.')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pool settings' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Pool settings' }));
    const excluded = within(sheet.getByRole('list', { name: 'Excluded for one model' })).getAllByRole('listitem');
    expect(excluded.map((row) => row.textContent)).toEqual(['NEAR AI CloudExcluded for Qwen 3.8 27BUse again']);
    fireEvent.click(sheet.getByRole('button', { name: 'Use NEAR AI Cloud for Qwen 3.8 27B again' }));
    await waitFor(() => expect(sheet.queryByRole('list', { name: 'Excluded for one model' })).toBeNull());
    fireEvent.click(sheet.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Stack' }));
    await waitFor(() => expect(within(rungs()[1]).getByText('Confidential · 2 providers')).toBeTruthy());
  });

  it('moves a pool to the top, which makes it the app default', async () => {
    setUpPools([pool]);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(2));
    const up = screen.getByRole('button', { name: /Move Qwen 3\.8 27B up/ });
    expect(up).toHaveProperty('disabled', false);
    fireEvent.click(up);
    await waitFor(() => expect(api.onboarding.setAppSharedModel).toHaveBeenCalledWith({ entry: pool }));
    await waitFor(() => expect(api.onboarding.setAppFallbacks).toHaveBeenLastCalledWith({ fallbacks: [{ slot: 'local' }] }));
    expect(api.onboarding.setAppDefault).not.toHaveBeenCalled();
  });

  it('lets the first entry go when a pool would then be first', async () => {
    setUpPools([pool]);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(2));
    fireEvent.click(rungs()[0].querySelector<HTMLButtonElement>('.wb-inf-open')!);
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    expect(side.getByRole('button', { name: 'Remove from stack' })).toHaveProperty('disabled', false);
  });

  it('answers a dry run from a pool that serves, and skips one nobody serves', async () => {
    setUpPools([pool, { slot: 'openrouter' }]);
    const unreachable = { ...slots, local: { ...slots.local, health: 'unreachable' } };
    api.onboarding.getStatus.mockResolvedValue({ ...status, appFallbacks: [pool, { slot: 'openrouter' }], slots: unreachable } as never);
    const [local, poolEntry] = poolStack().entries;
    const cloud = stack(false).entries[2];
    api.onboarding.describeAppStack.mockResolvedValue({ entries: [local, poolEntry, cloud], noPrivate: false });
    const { unmount } = render(<InferenceScreen />);
    // The rows draw from the slot status, before the pool's name loads.
    await waitFor(() => expect(within(rungs()[1]).getByText('Qwen 3.8 27B')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('status').textContent).toMatch(/Answered by Qwen 3\.8 27B\. 1 skipped\. Nothing was sent/);
    unmount();

    const [, stalePool] = poolStack('pool-no-provider').entries;
    api.onboarding.describeAppStack.mockResolvedValue({ entries: [local, stalePool, cloud], noPrivate: false });
    render(<InferenceScreen />);
    // Run judges the rows as drawn at the click, so wait for main's description to mark the pool.
    await waitFor(() => expect(within(rungs()[1]).getByText('No added provider serves this model now')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    // The rung's warning and the dry run's step both say why.
    expect(within(rungs()[1]).getAllByText('No added provider serves this model now')).toHaveLength(2);
    expect(screen.getByRole('status').textContent).toMatch(/Answered by anthropic\/claude\. 2 skipped\. Nothing was sent/);
  });

  it('corrects the verdict when main says a pool is skipped after Run was clicked', async () => {
    setUpPools([pool, { slot: 'openrouter' }]);
    const [local, stalePool] = poolStack('pool-no-provider').entries;
    const unreachable = { ...slots, local: { ...slots.local, health: 'unreachable' } };
    api.onboarding.getStatus.mockResolvedValue({ ...status, appFallbacks: [pool, { slot: 'openrouter' }], slots: unreachable } as never);
    const described = { entries: [local, stalePool, stack(false).entries[2]], noPrivate: false };
    const answers: Array<() => void> = [];
    api.onboarding.describeAppStack.mockImplementation(
      () => new Promise<InferenceStack>((resolve) => answers.push(() => resolve(described)))
    );
    render(<InferenceScreen />);
    await waitFor(() => expect(within(rungs()[1]).getByText('Qwen 3.8 27B')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('status').textContent).toMatch(/Answered by Qwen 3\.8 27B\. 1 skipped/);

    await act(async () => answers.forEach((answer) => answer()));
    expect(screen.getByRole('status').textContent).toMatch(/Answered by anthropic\/claude\. 2 skipped/);
    expect(within(rungs()[1]).queryByText('Answers now')).toBeNull();
    expect(within(rungs()[2]).getByText('Answers now')).toBeTruthy();
  });

  it('asks main again when the pool changes, so a rung skipped for want of a provider clears', async () => {
    setUpPools([pool]);
    const [local, stalePool] = poolStack('pool-no-provider').entries;
    api.onboarding.describeAppStack.mockResolvedValue({ entries: [local, stalePool], noPrivate: false });
    let send: ((next: ReturnType<typeof poolState>) => void) | null = null;
    stubElectronAPI({
      confidential: {
        ...poolBridge(),
        onState: vi.fn((callback: (next: ReturnType<typeof poolState>) => void): (() => void) => {
          send = callback;
          return () => undefined;
        }),
      },
    });
    render(<InferenceScreen />);
    await waitFor(() => expect(within(rungs()[1]).getByText('No added provider serves this model now')).toBeTruthy());

    // A provider is added or the minimum level lowered on Connections: main's description changes.
    api.onboarding.describeAppStack.mockResolvedValue(poolStack());
    act(() => send?.(poolState()));
    await waitFor(() => expect(within(rungs()[1]).queryByText('No added provider serves this model now')).toBeNull());
  });

  it('names the provider whose failed tool test skips a pool, and runs the test from the rung', async () => {
    setUpPools([pool]);
    const [local, stalePool] = poolStack('pool-no-provider').entries;
    api.onboarding.describeAppStack.mockResolvedValue({ entries: [local, stalePool], noPrivate: false });
    const base = poolState();
    const onlyPrem = base.enabled === true ? { ...base, providers: base.providers.filter((p) => p.id === 'prem') } : base;
    const confidential = {
      ...poolBridge(onlyPrem),
      rank: vi.fn(() => Promise.resolve({ floor: 'B', serving: [], excluded: [{ providerId: 'prem', reason: 'no-tools' }] })),
      retestTools: vi.fn().mockResolvedValue(onlyPrem),
    };
    stubElectronAPI({ confidential });
    render(<InferenceScreen />);
    const rung = await waitFor(() => {
      const found = rungs()[1];
      expect(within(found).getByText('Prem failed its tool test, so it can’t run agent chats')).toBeTruthy();
      return found;
    });
    await act(async () => {
      fireEvent.click(within(rung).getByRole('button', { name: 'Test Prem again' }));
    });
    expect(confidential.retestTools).toHaveBeenCalledWith({ id: 'prem' });
  });

  it('a pool in a project stack is described, and can’t come first there', async () => {
    setUpPools([]);
    render(
      <LevelStackSheet
        titleId="project-stack"
        kicker="Project"
        title="Model stack"
        lede="Chats in this project use this stack."
        initial={[{ slot: 'local' }, pool]}
        privacyLocked={false}
        save={vi.fn().mockResolvedValue(null)}
        onClose={vi.fn()}
      />
    );
    await waitFor(() => expect(rungs()).toHaveLength(2));
    const rung = rungs()[1];
    // The project's stack draws the same row as Inference.
    expect(rung.querySelector('.wb-inf-open b')?.textContent).toBe('Qwen 3.8 27B');
    await waitFor(() => expect(within(rung).getByText('About $0.012 a turn')).toBeTruthy());
    expect(rung.querySelector('.is-warn')).toBeNull();
    expect(screen.getByRole('button', { name: /Move Qwen 3\.8 27B up/ })).toHaveProperty('disabled', true);
    expect(
      screen.queryByText(
        'A confidential pool can follow Local or a cloud provider here, but can’t come first. To start with one, put it first in Inference, then go back to the Chat stack here.'
      )
    ).toBeTruthy();
  });
});

/** Maya shares these ids too, so a stack row for one of them has her as another route. */
function mayaAlsoShares(ids: string[], trusted = true) {
  const state = circles(trusted);
  state.snapshot.circles[0]!.offers[0]!.models.push(...ids.map((id) => ({ id, tools: true, contextLength: 32_768 })));
  api.circles.getState.mockResolvedValue(state);
}

const mayaQwen = { slot: 'peer' as const, modelId: 'qwen', peer: { circleId: CIRCLE, providerId: MAYA } };

/** Open a row's panel and return its Also available list. */
async function alsoAvailableFor(rung: HTMLElement) {
  fireEvent.click(rung.querySelector<HTMLButtonElement>('.wb-inf-open')!);
  const side = within(screen.getByRole('complementary', { name: 'Model details' }));
  return within(await side.findByRole('list', { name: 'Also available' }));
}

describe('Inference: Also available (inference stack spec decision 8)', () => {
  beforeEach(() => resetIpcStoresForTests());
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('switches a row to another route of its model and keeps its place', async () => {
    setUpPools([pool, { slot: 'openrouter' }]);
    mayaAlsoShares(['qwen']);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    const also = await alsoAvailableFor(rungs()[1]!);
    const viaMaya = await also.findByRole('button', { name: 'Switch to Maya' });
    expect(viaMaya).toHaveProperty('disabled', false);
    fireEvent.click(viaMaya);
    await waitFor(() =>
      expect(api.onboarding.setAppFallbacks).toHaveBeenCalledWith({ fallbacks: [mayaQwen, { slot: 'openrouter' }] })
    );
    expect(api.onboarding.setAppDefault).not.toHaveBeenCalled();
    expect(api.onboarding.setAppSharedModel).not.toHaveBeenCalled();
  });

  it('draws no Also available for a model with one route', async () => {
    setUpPools([pool]);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(2));
    fireEvent.click(rungs()[1]!.querySelector<HTMLButtonElement>('.wb-inf-open')!);
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    await side.findByRole('list', { name: 'Who serves it' });
    expect(side.queryByRole('list', { name: 'Also available' })).toBeNull();
  });

  it('won’t switch to a member the user doesn’t trust yet', async () => {
    setUpPools([pool]);
    mayaAlsoShares(['qwen'], false);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(2));
    const also = await alsoAvailableFor(rungs()[1]!);
    expect(await also.findByRole('button', { name: 'Switch to Maya' })).toHaveProperty('disabled', true);
    expect(also.getByText('Trust Maya on the Sharing tab first')).toBeTruthy();
  });

  it('won’t switch to a route already in the stack', async () => {
    setUpPools([pool, mayaQwen]);
    mayaAlsoShares(['qwen']);
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    const also = await alsoAvailableFor(rungs()[1]!);
    expect(await also.findByRole('button', { name: 'Switch to Maya' })).toHaveProperty('disabled', true);
    expect(also.getByText('Already in your stack')).toBeTruthy();
  });

  it('keeps a project stack’s rules: a member’s model can’t come first, and can follow', async () => {
    setUpPools([]);
    mayaAlsoShares(['qwen', 'qwen3-8b']);
    const save = vi.fn().mockResolvedValue(null);
    render(
      <LevelStackSheet
        titleId="project-stack"
        kicker="Project"
        title="Model stack"
        lede="Chats in this project use this stack."
        initial={[{ slot: 'local' }, pool]}
        privacyLocked={false}
        save={save}
        onClose={vi.fn()}
      />
    );
    await waitFor(() => expect(rungs()).toHaveLength(2));
    let also = await alsoAvailableFor(rungs()[0]!);
    expect(await also.findByRole('button', { name: 'Switch to Maya' })).toHaveProperty('disabled', true);
    expect(also.getByText(/A shared model can follow Local or a cloud provider here, but can’t come first/)).toBeTruthy();

    also = await alsoAvailableFor(rungs()[1]!);
    fireEvent.click(await also.findByRole('button', { name: 'Switch to Maya' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith([{ slot: 'local' }, mayaQwen]));
  });
});

describe('Inference: a model’s aliases (ADR 0083 decision 4)', () => {
  beforeEach(() => resetIpcStoresForTests());
  afterEach(() => {
    vi.clearAllMocks();
  });

  /** The catalog says Maya's qwen3-32b and OpenRouter's anthropic/claude are its `qwen`. */
  const aliasedState = () => {
    const state = poolState();
    if (!state.enabled) throw new Error('The pool fixture is off.');
    return { ...state, models: state.models.map((m) => (m.id === 'qwen' ? { ...m, aliases: ['qwen3-32b', 'anthropic/claude'] } : m)) };
  };

  it('switches a cloud row to the confidential route in the same place', async () => {
    setUpPools([{ slot: 'openrouter' }, maya]);
    stubElectronAPI({ confidential: poolBridge(aliasedState()) });
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    const also = await alsoAvailableFor(rungs()[1]!);
    fireEvent.click(await also.findByRole('button', { name: /^Switch to Confidential/ }));
    await waitFor(() => expect(api.onboarding.setAppFallbacks).toHaveBeenCalledWith({ fallbacks: [pool, maya] }));
  });

  it('opens a member’s aliased model from Show in Models', async () => {
    setUpPools([{ slot: 'openrouter' }]);
    stubElectronAPI({ confidential: poolBridge(aliasedState()) });
    render(<InferenceScreen />);
    await openSharing();
    const person = await screen.findByRole('region', { name: 'Maya' });
    fireEvent.click(within(person).getByRole('button', { name: 'Show in Models' }));
    const side = within(await screen.findByRole('complementary', { name: 'Model details' }));
    expect(side.getByRole('heading', { name: 'Qwen 3.8 27B' })).toBeTruthy();
    expect(side.getByText('Maya')).toBeTruthy();
  });

  it('keeps the open model and the picked route when the catalog arrives after the click', async () => {
    setUpPools([]);
    let arrive: (state: ReturnType<typeof aliasedState>) => void = () => undefined;
    const bridge = poolBridge(aliasedState());
    bridge.getState.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    stubElectronAPI({ confidential: bridge });
    render(<InferenceScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Models' }));
    fireEvent.click(await screen.findByRole('button', { name: /anthropic\/claude/ }));
    const details = () => within(screen.getByRole('complementary', { name: 'Model details' }));
    expect(details().getByRole('heading', { name: 'anthropic/claude' })).toBeTruthy();
    await act(async () => arrive(aliasedState()));
    expect(await details().findByRole('heading', { name: 'Qwen 3.8 27B' })).toBeTruthy();
    expect(details().getByRole('radio', { name: /OpenRouter/ })).toHaveProperty('checked', true);
  });
});

describe('Inference with a private project’s floor', () => {
  beforeEach(() => resetIpcStoresForTests());
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('ranks a private project’s pool with the project’s floor, in the rung and its side panel', async () => {
    setUpPools([]);
    const rank = vi.mocked(window.electronAPI.confidential.rank);
    render(
      <LevelStackSheet
        titleId="project-stack"
        kicker="Project"
        title="Model stack"
        lede="Chats in this project use this stack."
        initial={[{ slot: 'local' }, pool]}
        privacyLocked
        projectFloor="B"
        save={vi.fn().mockResolvedValue(null)}
        onClose={vi.fn()}
      />
    );
    await waitFor(() => expect(rungs()).toHaveLength(2));
    expect(rank).toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true, projectFloor: 'B' });
    const calls = rank.mock.calls.length;
    fireEvent.click(rungs()[1].querySelector<HTMLButtonElement>('.wb-inf-open')!);
    const side = within(screen.getByRole('complementary', { name: 'Model details' }));
    await side.findByRole('list', { name: 'Who serves it' });
    expect(rank.mock.calls.slice(calls)).toContainEqual([
      { modelId: 'qwen', privateProject: true, projectFloor: 'B' },
    ]);
    expect(rank).not.toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true });
    expect(side.getByText('Level B or better in this project')).toBeTruthy();
  });
});

describe('Inference tabs', () => {
  beforeEach(() => resetIpcStoresForTests());
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('opens on Stack with the inspector closed until a row is selected', async () => {
    setUp();
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    expect(selectedTab()).toBe('Stack');
    expect(screen.queryByRole('complementary', { name: 'Model details' })).toBeNull();
    fireEvent.click(rungs()[0]!.querySelector<HTMLButtonElement>('.wb-inf-open')!);
    expect(screen.getByRole('complementary', { name: 'Model details' })).toBeTruthy();
    // The inspector holds a stack row, so another tab closes it.
    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    expect(screen.queryByRole('complementary', { name: 'Model details' })).toBeNull();
  });

  it('has one Add model button, in the toolbar beside Try a request, which opens Models', async () => {
    setUp();
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    const add = screen.getAllByRole('button', { name: /Add model/ });
    expect(add).toHaveLength(1);
    expect(add[0]!.closest('.wb-inf-try')?.textContent).toContain('Try a request');
    fireEvent.click(add[0]!);
    expect(selectedTab()).toBe('Models');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows Sharing only in a Circle', async () => {
    setUp();
    api.circles.getState.mockResolvedValue(runningCircles({ circles: [] }));
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Stack', 'Models', 'Connections']);
  });

  it('groups Connections by zone', async () => {
    setUp();
    render(<InferenceScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    const groups = await screen.findAllByRole('region', { name: /· / });
    expect(groups.map((group) => group.getAttribute('aria-labelledby'))).toEqual([
      'inference-group-local',
      'inference-group-cloud',
    ]);
    expect(within(groups[0]!).getByRole('heading', { name: 'Local' })).toBeTruthy();
    expect(within(groups[1]!).getByRole('heading', { name: 'OpenRouter' })).toBeTruthy();
  });

  it('opens Connections from a row’s Sign in again', async () => {
    setUp();
    api.onboarding.getStatus.mockResolvedValue({
      ...status,
      slots: { ...slots, openrouter: { ...slots.openrouter, health: 'unauthorized' } },
    } as never);
    render(<InferenceScreen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    expect(selectedTab()).toBe('Connections');
  });

  it('opens Connections from the empty stack’s Connect', async () => {
    setUp({ fallbacks: [] });
    api.onboarding.getStatus.mockResolvedValue({ ...status, configured: false, appDefault: null, appFallbacks: [], slots: {} });
    api.onboarding.describeAppStack.mockResolvedValue({ entries: [], noPrivate: false });
    render(<InferenceScreen />);
    // Wait for the status and Circles to load, so the button clicked is the one that stays.
    await screen.findByRole('tab', { name: 'Sharing' });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(selectedTab()).toBe('Connections');
  });
});

describe('Inference from a link', () => {
  beforeEach(() => resetIpcStoresForTests());

  it.each([
    ['shared', { models: [{ id: 'qwen3-8b', tools: true }], circles: [CIRCLE] }, 'shared with Book club', 'Shared with Book club.'],
    ['paused', { models: [{ id: 'qwen3-8b', tools: true }], circles: [CIRCLE], paused: true }, 'sharing paused', "Paused: members can't use your models."],
    ['not shared', {}, 'not shared', 'Not sharing with your Circles.'],
  ])('says on the Local entry that it is %s, with a way to change it', async (_name, sharing, meta, line) => {
    setUp();
    api.circles.getState.mockResolvedValue({ ...circles(true), sharing: circleSharing(sharing) });
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()[0].querySelector('.wb-inf-row-text')?.textContent).toMatch(new RegExp(`${meta}$`)));
    expect(rungs()[1].textContent).not.toMatch(/shar(ed|ing) /);

    fireEvent.click(rungs()[0].querySelector('.wb-inf-open')!);
    const details = within(screen.getByRole('complementary', { name: 'Model details' }));
    expect(details.getByText(line)).toBeTruthy();
    fireEvent.click(details.getByRole('button', { name: 'Change sharing' }));
    expect(selectedTab()).toBe('Sharing');
  });

  it('says sharing is unavailable on the Local row while Circles aren’t connected, as its details do', async () => {
    setUp();
    const sharing = circleSharing({ models: [{ id: 'qwen3-8b', tools: true }], circles: [CIRCLE] });
    api.circles.getState.mockResolvedValue({ ...circles(true), status: 'failed', sharing });
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()[0].textContent).toContain('sharing unavailable'));
    fireEvent.click(rungs()[0].querySelector('.wb-inf-open')!);
    expect(screen.getAllByText("Circles aren't connected: members can't use your models.").length).toBeGreaterThan(0);
  });

  it('says in the Local details how to start sharing without a Circle, with nothing to change', async () => {
    setUp();
    api.circles.getState.mockResolvedValue(runningCircles({ circles: [] }));
    render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    expect(rungs()[0].textContent).not.toMatch(/shared/);
    fireEvent.click(rungs()[0].querySelector('.wb-inf-open')!);
    const details = within(screen.getByRole('complementary', { name: 'Model details' }));
    expect(details.getByText('Not sharing. Create or join a Circle to share this model.')).toBeTruthy();
    expect(details.queryByRole('button', { name: 'Change sharing' })).toBeNull();
  });

  it('leaves sharing out of a project’s stack', async () => {
    setUp();
    render(
      <LevelStackSheet
        titleId="project-stack"
        kicker="Project"
        title="Model stack"
        lede="Chats in this project use this stack."
        initial={[{ slot: 'local' }]}
        privacyLocked={false}
        save={vi.fn().mockResolvedValue(null)}
        onClose={vi.fn()}
      />
    );
    await waitFor(() => expect(rungs()).toHaveLength(1));
    expect(rungs()[0].textContent).not.toMatch(/shared/);
    fireEvent.click(rungs()[0].querySelector('.wb-inf-open')!);
    expect(screen.queryByText('Sharing')).toBeNull();
  });

  it('opens on the tab a link names, also while it is open', async () => {
    setUp();
    const { rerender } = render(<InferenceScreen focusPerson={{ tab: 'connections', seq: 1 }} />);
    expect(selectedTab()).toBe('Connections');
    rerender(<InferenceScreen focusPerson={{ tab: 'stack', seq: 2 }} />);
    expect(selectedTab()).toBe('Stack');
    await screen.findByRole('tab', { name: 'Sharing' });
  });

  it('opens Sharing at the person the link named', async () => {
    setUp();
    render(<InferenceScreen focusPerson={{ person: MAYA, seq: 1 }} />);
    const person = await screen.findByRole('region', { name: 'Maya' });
    expect(selectedTab()).toBe('Sharing');
    expect(person.className).toContain('is-focused');
  });

  it('moves to Sharing when a link names a person while Inference is open', async () => {
    setUp();
    const { rerender } = render(<InferenceScreen focusPerson={{ seq: 0 }} />);
    await screen.findByRole('tab', { name: 'Sharing' });
    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    rerender(<InferenceScreen focusPerson={{ person: MAYA, seq: 1 }} />);
    expect(selectedTab()).toBe('Sharing');
    expect(screen.getByRole('region', { name: 'Maya' }).className).toContain('is-focused');
    // The same request seen again leaves the user's tab alone.
    fireEvent.click(screen.getByRole('tab', { name: 'Stack' }));
    rerender(<InferenceScreen focusPerson={{ person: MAYA, seq: 1 }} />);
    expect(selectedTab()).toBe('Stack');
  });

  it('opens Connections with the add sheet for addConfidentialProvider', async () => {
    setUp();
    stubElectronAPI({ confidential: poolBridge() });
    render(<InferenceScreen addProviderRequest={1} />);
    expect(selectedTab()).toBe('Connections');
    expect(await screen.findByRole('dialog', { name: 'Add a confidential provider' })).toBeTruthy();
  });

  it('moves to Connections when an add request arrives while Inference is open', async () => {
    setUp();
    stubElectronAPI({ confidential: poolBridge() });
    const { rerender } = render(<InferenceScreen />);
    await waitFor(() => expect(rungs()).toHaveLength(3));
    rerender(<InferenceScreen addProviderRequest={1} />);
    expect(selectedTab()).toBe('Connections');
    expect(await screen.findByRole('dialog', { name: 'Add a confidential provider' })).toBeTruthy();
  });
});
