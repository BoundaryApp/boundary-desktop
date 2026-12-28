import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CIRCLE_KEY, circleSharing, circleSnapshot, runningCircles } from '../../../__tests__/circleFixtures';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import { ModelConnections } from '../ModelConnections';
import { setStackCapabilitiesForTests } from '../../stackCapabilities';

const onboardingApi = {
  getStatus: vi.fn(),
  probeSlotHealth: vi.fn(),
  listConfiguredEndpointModels: vi.fn(),
  discoverLocalLlms: vi.fn(),
  adoptLocalLlm: vi.fn(),
  startOAuthPkce: vi.fn(),
  cancelOAuthPkce: vi.fn(),
  listEndpointModels: vi.fn(),
  saveLlmConnection: vi.fn(),
  updateLlmModel: vi.fn(),
  sendLlmTestMessage: vi.fn(),
  clearLlmSlot: vi.fn(),
  setAppDefault: vi.fn(),
  setAppFallbacks: vi.fn(),
};

const localOnlyStatus = {
  configured: true,
  encryptionAvailable: true,
  appDefault: 'local' as const,
  slots: {
    local: {
      configured: true,
      endpointUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen3:14b',
      provider: 'ollama',
      providerDisplayName: 'Ollama',
      capabilities: {
        kind: 'local-llm' as const,
        modelChangePolicy: 'selectable' as const,
        endpointChangePolicy: 'editable' as const,
        supportsModelRefresh: true,
      },
      health: 'reachable' as const,
    },
  },
};

const bothStatus = {
  configured: true,
  encryptionAvailable: true,
  appDefault: 'local' as const,
  slots: {
    local: localOnlyStatus.slots.local,
    openrouter: {
      configured: true,
      endpointUrl: 'https://openrouter.ai/api/v1',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      providerDisplayName: 'OpenRouter',
      capabilities: {
        kind: 'oauth' as const,
        modelChangePolicy: 'selectable' as const,
        endpointChangePolicy: 'fixed' as const,
        supportsModelRefresh: true,
      },
      health: 'reachable' as const,
      apiKey: { configured: true, preview: 'sk-or-…7f2a' },
    },
  },
};

describe('Model sources', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetIpcStoresForTests();
    Element.prototype.scrollIntoView = vi.fn();
    stubElectronAPI({ onboarding: onboardingApi });
    onboardingApi.probeSlotHealth.mockImplementation(async () => ({
      success: true,
      health: 'reachable',
      status: await onboardingApi.getStatus(),
    }));
    onboardingApi.listConfiguredEndpointModels.mockResolvedValue({ success: true, models: [] });
  });

  it('offers to scan this Mac and connect OpenRouter when nothing is connected', async () => {
    onboardingApi.getStatus.mockResolvedValue({
      configured: false,
      encryptionAvailable: true,
      appDefault: null,
      slots: {},
    });

    render(<ModelConnections />);

    expect(await screen.findByText('Scan this machine')).toBeTruthy();
    expect(screen.getByText('Connect OpenRouter')).toBeTruthy();
    // With neither connected, both offers are solid.
    expect(screen.getByRole('button', { name: 'Scan this machine' }).className).toContain('wb-btn-solid');
    expect(screen.getByRole('button', { name: 'Connect OpenRouter' }).className).toContain('wb-btn-solid');
  });

  describe('with the agent stack on another computer', () => {
    const noModel = { configured: false, encryptionAvailable: true, appDefault: null as null, slots: {} };
    const ask = (model: unknown) => {
      const getOwnModel = vi.fn().mockResolvedValue(model);
      stubElectronAPI({ onboarding: onboardingApi, assistantStack: { getOwnModel } });
      setStackCapabilitiesForTests({ hostCallbacks: false });
      return getOwnModel;
    };

    it("offers no scan here and names the model set up on the stack's computer", async () => {
      onboardingApi.getStatus.mockResolvedValue(noModel);
      ask({ modelId: 'qwen3-30b', endpointUrl: 'http://host.docker.internal:1234/v1' });

      render(<ModelConnections />);

      expect(
        await screen.findByText(
          'Until you connect a model here, it uses the one set up on that computer: qwen3-30b at http://host.docker.internal:1234/v1.'
        )
      ).toBeTruthy();
      expect(screen.getByText(/runs on another computer, so it can’t reach Ollama or LM Studio on this one yet/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Scan this machine' })).toBeNull();
      expect(screen.getByText('Connect OpenRouter')).toBeTruthy();
    });

    it('says a connected local model is out of its reach, and names no stack model while Boundary applies one', async () => {
      onboardingApi.getStatus.mockResolvedValue(localOnlyStatus);
      ask({ modelId: 'qwen3-30b', endpointUrl: null });

      render(<ModelConnections />);

      expect(await screen.findByText(/can’t reach this model on this one yet/)).toBeTruthy();
      expect(screen.queryByText(/Until you connect a model here/)).toBeNull();
    });
  });

  it('shows sharing as a status line beside the local model, with the controls below it', async () => {
    onboardingApi.getStatus.mockResolvedValue(localOnlyStatus);
    const state = runningCircles({
      circles: [circleSnapshot({ name: 'Workshop' })],
      sharing: circleSharing({ models: [{ id: 'qwen3:14b', tools: true }], circles: [CIRCLE_KEY], paused: true }),
    });
    stubElectronAPI({ onboarding: onboardingApi, circles: { getState: vi.fn().mockResolvedValue(state) } });

    render(<ModelConnections />);

    expect(await screen.findByText("Paused: members can't use your models.")).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Share your models' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume sharing' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Away mode' })).toBeNull();
  });

  it('cancels a pending OpenRouter sign-in without showing an error', async () => {
    onboardingApi.getStatus.mockResolvedValue(localOnlyStatus);
    let finishSignIn: (result: { success: boolean; error?: string }) => void = () => undefined;
    onboardingApi.startOAuthPkce.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSignIn = resolve;
        })
    );
    onboardingApi.cancelOAuthPkce.mockImplementation(async () => {
      finishSignIn({ success: false, error: 'OAuth authorization was cancelled.' });
      return { success: true };
    });

    render(<ModelConnections />);

    fireEvent.click(await screen.findByText('Connect OpenRouter'));
    expect(await screen.findByText(/Waiting for OpenRouter sign-in/)).toBeTruthy();
    expect(screen.getByText('Connect OpenRouter').closest('button')).toHaveProperty('disabled', true);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onboardingApi.cancelOAuthPkce).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText(/Waiting for OpenRouter sign-in/)).toBeNull());
    expect(screen.getByText('Connect OpenRouter').closest('button')).toHaveProperty('disabled', false);
    expect(screen.queryByText(/cancelled/)).toBeNull();
    expect(onboardingApi.listEndpointModels).not.toHaveBeenCalled();
  });

  it('shows the model-list error when OpenRouter connects but its models fail to load', async () => {
    onboardingApi.getStatus.mockResolvedValue(localOnlyStatus);
    onboardingApi.startOAuthPkce.mockResolvedValue({
      success: true,
      credentials: {
        endpointUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-test',
        authScheme: 'bearer',
        providerId: 'openrouter',
      },
    });
    onboardingApi.listEndpointModels.mockResolvedValue({ success: false, models: [], error: 'HTTP 503: unavailable' });

    render(<ModelConnections />);
    fireEvent.click(await screen.findByText('Connect OpenRouter'));

    expect(await screen.findByText('HTTP 503: unavailable')).toBeTruthy();
    expect(screen.queryByText('No models available after connect.')).toBeNull();
    expect(onboardingApi.saveLlmConnection).not.toHaveBeenCalled();
  });

  it('shows a live local card beside OpenRouter’s connect', async () => {
    onboardingApi.getStatus.mockResolvedValue(localOnlyStatus);

    render(<ModelConnections />);

    expect(await screen.findByText('Ollama')).toBeTruthy();
    expect(screen.getByText('Connect OpenRouter')).toBeTruthy();
    expect(screen.getByText('http://127.0.0.1:11434/v1')).toBeTruthy();
  });

  it('says a model that is not loaded is loading while the check runs, then shows the check’s error', async () => {
    onboardingApi.getStatus.mockResolvedValue({
      configured: false,
      encryptionAvailable: true,
      appDefault: null,
      slots: {},
    });
    onboardingApi.discoverLocalLlms.mockResolvedValue({
      success: true,
      endpoints: [
        {
          runtime: 'ollama',
          displayName: 'Ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: [{ id: 'qwen3:14b', loaded: false }],
        },
      ],
    });
    let finishAdopt: (result: { success: false; error: string }) => void = () => {};
    onboardingApi.adoptLocalLlm.mockReturnValue(
      new Promise((resolve) => {
        finishAdopt = resolve;
      })
    );

    render(<ModelConnections />);
    fireEvent.click(await screen.findByRole('button', { name: 'Scan this machine' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use qwen3:14b (not loaded)' }));

    expect(
      await screen.findByText('Loading qwen3:14b. The first answer can take a minute.')
    ).toBeTruthy();
    expect(onboardingApi.adoptLocalLlm).toHaveBeenCalledWith({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen3:14b',
    });

    finishAdopt({ success: false, error: 'The model did not answer within 180 seconds.' });

    expect(await screen.findByText('The model did not answer within 180 seconds.')).toBeTruthy();
    expect(screen.queryByText('Loading qwen3:14b. The first answer can take a minute.')).toBeNull();
  });

  it('disconnects local', async () => {
    onboardingApi.getStatus.mockResolvedValue(bothStatus);
    onboardingApi.clearLlmSlot.mockResolvedValue({
      success: true,
      status: {
        configured: true,
        encryptionAvailable: true,
        appDefault: 'openrouter',
        slots: { openrouter: bothStatus.slots.openrouter },
      },
    });

    render(<ModelConnections />);

    const disconnectButtons = await screen.findAllByRole('button', { name: 'Disconnect' });
    fireEvent.click(disconnectButtons[0]);

    await waitFor(() => {
      expect(onboardingApi.clearLlmSlot).toHaveBeenCalledWith({ slot: 'local' });
    });
  });

  describe('what an action says, in the card it was pressed in', () => {
    const noModel = { configured: false, encryptionAvailable: true, appDefault: null as null, slots: {} };
    const lmStudio = {
      runtime: 'lmstudio',
      displayName: 'LM Studio',
      baseUrl: 'http://127.0.0.1:1234/v1',
      models: [
        { id: 'first-model', loaded: true },
        { id: 'second-model', loaded: true },
      ],
    };
    const card = async (name: 'Local' | 'OpenRouter') =>
      within((await screen.findByRole('heading', { level: 3, name })).closest('article')!);

    it('puts a refused adopt right after the model that was picked', async () => {
      onboardingApi.getStatus.mockResolvedValue(noModel);
      onboardingApi.discoverLocalLlms.mockResolvedValue({ success: true, endpoints: [lmStudio] });
      onboardingApi.adoptLocalLlm.mockResolvedValue({ success: false, error: 'Encryption is unavailable.' });

      render(<ModelConnections />);
      const local = await card('Local');
      fireEvent.click(local.getByRole('button', { name: 'Scan this machine' }));
      const picked = await local.findByRole('button', { name: 'Use first-model (loaded)' });
      fireEvent.click(picked);

      const alert = await local.findByRole('alert');
      expect(alert.textContent).toBe('Encryption is unavailable.');
      expect(picked.nextElementSibling).toBe(alert);
      expect(screen.getAllByText('Encryption is unavailable.')).toHaveLength(1);
    });

    it('says in the Local card that a scan failed, then that a second one found nothing', async () => {
      onboardingApi.getStatus.mockResolvedValue(noModel);
      onboardingApi.discoverLocalLlms.mockResolvedValueOnce({ success: false, endpoints: [], error: 'Scan broke.' });
      onboardingApi.discoverLocalLlms.mockResolvedValueOnce({ success: true, endpoints: [] });

      render(<ModelConnections />);
      const local = await card('Local');
      fireEvent.click(local.getByRole('button', { name: 'Scan this machine' }));
      expect((await local.findByRole('alert')).textContent).toBe('Scan broke.');

      fireEvent.click(local.getByRole('button', { name: 'Scan this machine' }));
      expect((await local.findByRole('status')).textContent).toMatch(/No local runtime found/);
      expect(screen.queryByText('Scan broke.')).toBeNull();
    });

    it('confirms an adopted model in the Local card', async () => {
      onboardingApi.getStatus.mockResolvedValue(noModel);
      onboardingApi.discoverLocalLlms.mockResolvedValue({ success: true, endpoints: [lmStudio] });
      onboardingApi.adoptLocalLlm.mockImplementation(async () => {
        onboardingApi.getStatus.mockResolvedValue(localOnlyStatus);
        return { success: true, status: localOnlyStatus };
      });

      render(<ModelConnections />);
      const local = await card('Local');
      fireEvent.click(local.getByRole('button', { name: 'Scan this machine' }));
      fireEvent.click(await local.findByRole('button', { name: 'Use first-model (loaded)' }));

      expect((await local.findByText(/Local runtime connected/)).closest('[role="status"]')).toBeTruthy();
    });

    it.each(['Local', 'OpenRouter'] as const)('keeps %s Test and Disconnect failures in that card', async (name) => {
      onboardingApi.getStatus.mockResolvedValue(bothStatus);
      onboardingApi.sendLlmTestMessage.mockResolvedValue({ success: false, error: 'No answer.' });
      onboardingApi.clearLlmSlot.mockResolvedValue({ success: false, error: 'Still connected.' });

      render(<ModelConnections />);
      const own = await card(name);
      const other = await card(name === 'Local' ? 'OpenRouter' : 'Local');

      fireEvent.click(own.getByRole('button', { name: 'Test' }));
      expect((await own.findByRole('alert')).textContent).toBe('No answer.');
      expect(other.queryByRole('alert')).toBeNull();

      await waitFor(() => expect(own.getByRole('button', { name: 'Disconnect' })).toHaveProperty('disabled', false));
      fireEvent.click(own.getByRole('button', { name: 'Disconnect' }));
      expect(await own.findByText('Still connected.')).toBeTruthy();
      expect(screen.getAllByRole('alert')).toHaveLength(1);
    });

    it('drops an earlier test reply when the next test fails', async () => {
      onboardingApi.getStatus.mockResolvedValue(localOnlyStatus);
      onboardingApi.sendLlmTestMessage.mockResolvedValueOnce({ success: true, content: 'ready' });
      onboardingApi.sendLlmTestMessage.mockResolvedValueOnce({ success: false, error: 'No answer.' });

      render(<ModelConnections />);
      const local = await card('Local');
      fireEvent.click(local.getByRole('button', { name: 'Test' }));
      expect((await local.findByText('ready')).closest('[role="status"]')).toBeTruthy();

      await waitFor(() => expect(local.getByRole('button', { name: 'Test' })).toHaveProperty('disabled', false));
      fireEvent.click(local.getByRole('button', { name: 'Test' }));
      expect((await local.findByRole('alert')).textContent).toBe('No answer.');
      expect(local.queryByText('ready')).toBeNull();
    });

    it('keeps a failed status load, which belongs to no card, below the cards', async () => {
      onboardingApi.getStatus.mockRejectedValue(new Error('Status broke.'));

      render(<ModelConnections />);

      expect((await screen.findByText('Status broke.')).closest('article')).toBeNull();
    });
  });

  it('lists one card per catalog provider after OpenRouter', async () => {
    onboardingApi.getStatus.mockResolvedValue(bothStatus);

    render(<ModelConnections />);

    const headings = (await screen.findAllByRole('heading', { level: 3 })).map((h) => h.textContent);
    expect(headings.indexOf('Hugging Face')).toBeGreaterThan(headings.indexOf('OpenRouter'));
    expect(headings.indexOf('Venice')).toBeGreaterThan(headings.indexOf('Hugging Face'));
    expect(headings.indexOf('NEAR AI Cloud')).toBeGreaterThan(headings.indexOf('Venice'));
    expect(screen.getAllByRole('button', { name: 'Paste a key' })).toHaveLength(3);
  });

  it('shows a connected catalog provider with Make default while Local is the default', async () => {
    onboardingApi.getStatus.mockResolvedValue({
      ...bothStatus,
      slots: {
        ...bothStatus.slots,
        'provider:huggingface': {
          configured: true,
          provider: 'huggingface',
          providerDisplayName: 'Hugging Face',
          modelId: 'deepseek-ai/DeepSeek-V4.1-Flash',
          apiKey: { configured: true, preview: 'hf_…9z3k' },
          health: 'reachable',
        },
      },
    });

    render(<ModelConnections />);

    expect(await screen.findByText('hf_…9z3k')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Make default' })).toBeTruthy();
  });

  it('probes a configured catalog slot on load', async () => {
    onboardingApi.getStatus.mockResolvedValue({
      ...bothStatus,
      slots: {
        ...bothStatus.slots,
        'provider:huggingface': {
          configured: true,
          endpointUrl: 'https://router.huggingface.co/v1',
          provider: 'huggingface',
          providerDisplayName: 'Hugging Face',
          apiKey: { configured: true, preview: 'hf_…9z3k' },
        },
      },
    });

    render(<ModelConnections />);

    await waitFor(() =>
      expect(onboardingApi.probeSlotHealth).toHaveBeenCalledWith({ slot: 'provider:huggingface' })
    );
  });
});
