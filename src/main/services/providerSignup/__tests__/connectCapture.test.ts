import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeCapturedSlot, takeAndSaveCapture, type ConnectCaptureDeps } from '../connectCapture';
import { catalogEntry } from '../../../../shared/providerCatalog';
import { MANUAL_LLM_CAPABILITIES } from '../../../../shared/llmConnectionDefaults';
import { JSON_RPC_METHOD_NOT_FOUND, JsonRpcGatewayError } from '../../assistant/hermes/vendor/json-rpc-channel';
import type {
  InferenceProvidersStatus,
  ProbeSlotHealthResult,
  SaveLlmConnectionResult,
} from '../../../../shared/types/onboarding';

const entry = catalogEntry('huggingface')!;
const CAPTURE_ID = `capture_${'0123456789abcdef'.repeat(2)}`;
const KEY = 'hf_secretTOKENvalue123';
const args = { entry, captureId: CAPTURE_ID };

const NEVER_FOUND = 'Hermes no longer has the key, so nothing was saved. Ask the agent to create a new key.';
const UPDATE_STACK =
  "This version of the agent stack can't hand keys to Boundary. Update it, then ask the agent to create a new key.";
const SOMETHING_ELSE = 'Hermes handed back something other than the key, so nothing was saved.';

const notYet = () =>
  new JsonRpcGatewayError('no capture with that id: already taken, expired or never stored', { code: 5095 });

function status(appDefault: string | null): InferenceProvidersStatus {
  return { appDefault } as unknown as InferenceProvidersStatus;
}

function makeDeps(overrides: Partial<ConnectCaptureDeps> = {}) {
  const base = {
    take: vi.fn(async () => ({ name: 'HF_TOKEN', origin: 'https://huggingface.co', value: KEY }) as unknown),
    save: vi.fn(async (): Promise<SaveLlmConnectionResult> => ({ success: true, status: status(null) })),
    probe: vi.fn(
      async (): Promise<ProbeSlotHealthResult> => ({ success: true, health: 'reachable', status: status(null) })
    ),
    delay: vi.fn((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  };
  return Object.assign(base, overrides) as typeof base;
}

describe('takeAndSaveCapture (take and save)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes the key and saves it into the catalog slot without making it the default', async () => {
    const deps = makeDeps();
    const outcome = await takeAndSaveCapture(args, deps);
    expect(deps.take).toHaveBeenCalledWith({ id: CAPTURE_ID });
    expect(deps.save).toHaveBeenCalledWith({
      endpointUrl: 'https://router.huggingface.co/v1',
      apiKey: KEY,
      modelId: entry.connection.defaultModel,
      provider: 'huggingface',
      providerDisplayName: 'Hugging Face',
      authScheme: 'bearer',
      capabilities: MANUAL_LLM_CAPABILITIES,
      slot: 'provider:huggingface',
      makeDefault: false,
    });
    expect(deps.probe).not.toHaveBeenCalled();
    expect(outcome).toEqual({ ok: true, isDefault: false });
    expect(JSON.stringify(outcome)).not.toContain(KEY);
  });

  it('retries while Hermes has not written the capture yet', async () => {
    const take = vi
      .fn()
      .mockRejectedValueOnce(notYet())
      .mockRejectedValueOnce(notYet())
      .mockResolvedValue({ name: 'HF_TOKEN', origin: 'https://huggingface.co', value: KEY });
    const deps = makeDeps({ take });
    const pending = takeAndSaveCapture(args, deps);
    await vi.advanceTimersByTimeAsync(249);
    expect(take).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(take).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(take).toHaveBeenCalledTimes(3);
    expect(await pending).toMatchObject({ ok: true });
    expect(deps.delay.mock.calls.map(([ms]) => ms)).toEqual([250, 500]);
  });

  it('gives up after five attempts and saves nothing', async () => {
    const take = vi.fn(async () => {
      throw notYet();
    });
    const deps = makeDeps({ take });
    const pending = takeAndSaveCapture(args, deps);
    await vi.advanceTimersByTimeAsync(250 + 500 + 1000 + 2000);
    expect(await pending).toEqual({ ok: false, error: NEVER_FOUND });
    expect(take).toHaveBeenCalledTimes(5);
    expect(deps.delay.mock.calls.map(([ms]) => ms)).toEqual([250, 500, 1000, 2000]);
    expect(deps.save).not.toHaveBeenCalled();
  });

  it('says to update the stack when it has no vault.take, without retrying', async () => {
    const take = vi.fn(async () => {
      throw new JsonRpcGatewayError('unknown method: vault.take', { code: JSON_RPC_METHOD_NOT_FOUND });
    });
    const deps = makeDeps({ take });
    expect(await takeAndSaveCapture(args, deps)).toMatchObject({ ok: false, error: UPDATE_STACK });
    expect(take).toHaveBeenCalledTimes(1);
    expect(deps.delay).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
  });

  it('stops at once on any other take error and quotes it', async () => {
    const take = vi.fn(async () => {
      throw new JsonRpcGatewayError('taking the capture failed', { code: 5095 });
    });
    const deps = makeDeps({ take });
    expect(await takeAndSaveCapture(args, deps)).toMatchObject({
      ok: false,
      error: "Boundary couldn't take the key from Hermes, so nothing was saved: taking the capture failed",
    });
    expect(take).toHaveBeenCalledTimes(1);
    expect(deps.save).not.toHaveBeenCalled();
  });

  it.each([
    ['another name', { name: 'OTHER', origin: 'https://huggingface.co', value: KEY }],
    ['no value', { name: 'HF_TOKEN', origin: 'https://huggingface.co', value: '' }],
    ['a non-string value', { name: 'HF_TOKEN', origin: 'https://huggingface.co', value: 42 }],
    ['an oversized value', { name: 'HF_TOKEN', origin: 'https://huggingface.co', value: 'x'.repeat(16 * 1024 + 1) }],
    ['no object', null],
  ])('refuses a take that returns %s', async (_label, result) => {
    const deps = makeDeps({ take: vi.fn(async () => result as unknown) });
    const outcome = await takeAndSaveCapture(args, deps);
    expect(outcome).toMatchObject({ ok: false, error: SOMETHING_ELSE });
    expect(JSON.stringify(outcome)).not.toContain(KEY);
    expect(deps.save).not.toHaveBeenCalled();
  });

  it('reports a failed save with its error and never the key', async () => {
    const deps = makeDeps({
      save: vi.fn(async (): Promise<SaveLlmConnectionResult> => ({ success: false, error: `bad key ${KEY}` })),
    });
    const outcome = await takeAndSaveCapture(args, deps);
    expect(outcome.ok === false && outcome.error).toContain('bad key');
    expect(JSON.stringify(outcome)).not.toContain(KEY);
  });

  it('saves a key with surrounding spaces trimmed and redacts the trimmed form', async () => {
    const deps = makeDeps({
      take: vi.fn(async () => ({ name: 'HF_TOKEN', origin: 'https://huggingface.co', value: `  ${KEY}\n` }) as unknown),
      save: vi.fn(async (): Promise<SaveLlmConnectionResult> => ({ success: false, error: `bad key ${KEY}` })),
    });
    const outcome = await takeAndSaveCapture(args, deps);
    expect(deps.save).toHaveBeenCalledWith(expect.objectContaining({ apiKey: KEY }));
    expect(outcome.ok).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain(KEY);
  });

  it('refuses a value that is only whitespace', async () => {
    const deps = makeDeps({
      take: vi.fn(async () => ({ name: 'HF_TOKEN', origin: 'https://huggingface.co', value: '   ' }) as unknown),
    });
    expect(await takeAndSaveCapture(args, deps)).toMatchObject({ ok: false, error: SOMETHING_ELSE });
    expect(deps.save).not.toHaveBeenCalled();
  });

  it('keeps the key out of the error when the save throws', async () => {
    const deps = makeDeps({
      save: vi.fn(async (): Promise<SaveLlmConnectionResult> => {
        throw new Error(`encrypt failed for ${KEY}`);
      }),
    });
    const outcome = await takeAndSaveCapture(args, deps);
    expect(outcome.ok).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain(KEY);
  });
});

describe('takeAndSaveCapture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls onTakeSent once before the first take', async () => {
    const order: string[] = [];
    const take = vi
      .fn()
      .mockImplementationOnce(async () => {
        order.push('take');
        throw notYet();
      })
      .mockImplementationOnce(async () => {
        order.push('take');
        throw notYet();
      })
      .mockImplementation(async () => {
        order.push('take');
        return { name: 'HF_TOKEN', origin: 'https://huggingface.co', value: KEY };
      });
    const onTakeSent = vi.fn(async () => {
      order.push('onTakeSent');
    });
    const deps = makeDeps({ take });
    const pending = takeAndSaveCapture({ ...args, onTakeSent }, deps);
    await vi.advanceTimersByTimeAsync(250 + 500);
    expect(await pending).toEqual({ ok: true, isDefault: false });
    expect(onTakeSent).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['onTakeSent', 'take', 'take', 'take']);
  });

  it('returns whether the saved slot is the default, and never the status or the key', async () => {
    const deps = makeDeps({
      save: vi.fn(async (): Promise<SaveLlmConnectionResult> => ({ success: true, status: status('provider:huggingface') })),
    });
    const result = await takeAndSaveCapture(args, deps);
    expect(result).toEqual({ ok: true, isDefault: true });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('returns the failure text when the take finds nothing', async () => {
    const deps = makeDeps({
      take: vi.fn(async () => {
        throw notYet();
      }),
    });
    const pending = takeAndSaveCapture(args, deps);
    await vi.advanceTimersByTimeAsync(250 + 500 + 1000 + 2000);
    expect(await pending).toEqual({ ok: false, error: NEVER_FOUND });
  });
});

describe('probeCapturedSlot', () => {
  it('probes the slot and reads the default from the probed status', async () => {
    const deps = makeDeps({
      probe: vi.fn(
        async (): Promise<ProbeSlotHealthResult> => ({
          success: true,
          health: 'reachable',
          status: status('provider:huggingface'),
        })
      ),
    });
    expect(await probeCapturedSlot({ entry, isDefault: false }, deps)).toEqual({ health: 'reachable', isDefault: true });
    expect(deps.probe).toHaveBeenCalledWith('provider:huggingface');
  });

  it('keeps the saved default and reports unknown health when the probe throws', async () => {
    const deps = makeDeps({
      probe: vi.fn(async (): Promise<ProbeSlotHealthResult> => {
        throw new Error('offline');
      }),
    });
    expect(await probeCapturedSlot({ entry, isDefault: true }, deps)).toEqual({ health: 'unknown', isDefault: true });
  });
});
