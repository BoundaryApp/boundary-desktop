import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InferenceChainEntry } from '../../../../shared/types/inferenceChain';
import { installElectronAPI, stubElectronAPI } from '../../../__tests__/electronApiFake';
import { forgetListedModels, useListedModels } from '../useListedModels';

const slots = {
  local: { configured: true, modelId: 'gemma' },
  openrouter: { configured: true, modelId: 'a/b', endpointUrl: 'https://openrouter.ai/api/v1' },
  'provider:huggingface': { configured: false },
};
const entries: InferenceChainEntry[] = [
  { slot: 'local' },
  { slot: 'openrouter' },
  { slot: 'provider:huggingface' },
  { slot: 'confidential', modelId: 'qwen' },
];

function stub(list: ReturnType<typeof vi.fn>) {
  installElectronAPI();
  stubElectronAPI({ onboarding: { listConfiguredEndpointModels: list } });
}

async function mount() {
  const hook = renderHook(() => useListedModels(entries, slots));
  await act(async () => undefined);
  return hook;
}

describe('useListedModels', () => {
  beforeEach(() => forgetListedModels());

  it('reads only configured cloud slots in the stack, once while the app runs', async () => {
    const list = vi.fn().mockResolvedValue({ success: true, models: [{ id: 'a/b' }] });
    stub(list);
    const { result, unmount } = await mount();
    expect(result.current).toEqual({ openrouter: [{ id: 'a/b' }] });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith({ slot: 'openrouter' });
    unmount();
    await mount();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('leaves a failed read out and asks again next time', async () => {
    const list = vi.fn().mockResolvedValueOnce({ success: false, models: [], error: 'down' }).mockRejectedValueOnce(new Error('gone'));
    stub(list);
    const first = await mount();
    expect(first.result.current).toEqual({});
    first.unmount();
    const second = await mount();
    expect(second.result.current).toEqual({});
    expect(list).toHaveBeenCalledTimes(2);
  });
});
