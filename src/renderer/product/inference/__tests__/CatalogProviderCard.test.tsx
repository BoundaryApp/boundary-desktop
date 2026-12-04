import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import { MANUAL_LLM_CAPABILITIES } from '../../../../shared/llmConnectionDefaults';
import { PROVIDER_CATALOG } from '../../../../shared/providerCatalog';
import type { InferenceProvidersStatus, LlmSlotStatus } from '../../../../shared/types/onboarding';
import { CatalogProviderCard } from '../CatalogProviderCard';

const entry = PROVIDER_CATALOG[0];
const slot = `provider:${entry.id}` as const;

const onboardingApi = {
  getStatus: vi.fn(),
  saveLlmConnection: vi.fn(),
  probeSlotHealth: vi.fn(),
  setAppDefault: vi.fn(),
  clearLlmSlot: vi.fn(),
};

const connected = (health: LlmSlotStatus['health'] = 'reachable'): LlmSlotStatus => ({
  configured: true,
  endpointUrl: entry.connection.baseUrl,
  modelId: entry.connection.defaultModel,
  provider: entry.id,
  providerDisplayName: entry.displayName,
  apiKey: { configured: true, preview: 'hf_…9z3k' },
  health,
});

describe('CatalogProviderCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetIpcStoresForTests();
    stubElectronAPI({ onboarding: onboardingApi });
    onboardingApi.getStatus.mockResolvedValue({
      configured: true,
      encryptionAvailable: true,
      appDefault: null,
      slots: {},
    });
    onboardingApi.saveLlmConnection.mockResolvedValue({ success: true });
    onboardingApi.probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
    onboardingApi.setAppDefault.mockResolvedValue({ success: true });
    onboardingApi.clearLlmSlot.mockResolvedValue({ success: true });
  });

  const paste = (key: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Paste a key' }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: key } });
  };

  it('shows an unconnected provider as untried with a Paste a key button', () => {
    render(<CatalogProviderCard entry={entry} />);
    expect(screen.getByText(entry.displayName)).toBeTruthy();
    expect(screen.getByText(entry.summary)).toBeTruthy();
    expect(screen.getByText('Not tried yet.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Paste a key' })).toBeTruthy();
  });

  it('opens a password field and saves the key without making it the default, then probes', async () => {
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_secret');
    expect((screen.getByLabelText('API key') as HTMLInputElement).type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => expect(onboardingApi.probeSlotHealth).toHaveBeenCalledWith({ slot }));
    expect(onboardingApi.saveLlmConnection).toHaveBeenCalledWith({
      endpointUrl: entry.connection.baseUrl,
      apiKey: 'hf_secret',
      modelId: entry.connection.defaultModel,
      provider: entry.id,
      providerDisplayName: entry.displayName,
      authScheme: 'bearer',
      capabilities: MANUAL_LLM_CAPABILITIES,
      slot,
      makeDefault: false,
    });
    expect(onboardingApi.setAppDefault).not.toHaveBeenCalled();
  });

  it('keeps the slot and says the key was refused when the probe is unauthorized', async () => {
    // What main answers for a refused key: the catalog save skips the test chat and succeeds,
    // then the probe reads the provider's 401 as unauthorized and passes its error text along.
    const saved: InferenceProvidersStatus = {
      configured: true,
      encryptionAvailable: true,
      appDefault: null,
      slots: { [slot]: connected() },
    };
    onboardingApi.saveLlmConnection.mockResolvedValue({ success: true, status: saved });
    onboardingApi.probeSlotHealth.mockResolvedValue({
      success: true,
      health: 'unauthorized',
      status: { ...saved, slots: { [slot]: connected('unauthorized') } },
      error: 'HTTP 401: {"error":"Invalid credentials in Authorization header"}',
    });
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_bad');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText("Hugging Face didn’t accept this key.")).toBeTruthy();
    expect(document.body.textContent).not.toContain('HTTP 401');
    expect(document.body.textContent).not.toContain('Invalid credentials');
    expect(onboardingApi.clearLlmSlot).not.toHaveBeenCalled();
    expect(onboardingApi.setAppDefault).not.toHaveBeenCalled();
    expect(onboardingApi.saveLlmConnection.mock.calls[0][0].makeDefault).toBe(false);
  });

  it('clears the pasted key from the field once Connect resolves, on success or failure', async () => {
    onboardingApi.saveLlmConnection.mockResolvedValue({ success: false, error: 'Save failed.' });
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_secret');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('Save failed.')).toBeTruthy();
    expect(onboardingApi.probeSlotHealth).not.toHaveBeenCalled();
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
    expect(document.body.innerHTML).not.toContain('hf_secret');

    onboardingApi.saveLlmConnection.mockResolvedValue({ success: true });
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'hf_second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(onboardingApi.probeSlotHealth).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByLabelText('API key')).toBeNull());
    expect(document.body.innerHTML).not.toContain('hf_second');
    // Opened again, the field starts empty.
    fireEvent.click(screen.getByRole('button', { name: 'Paste a key' }));
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
  });

  it('shows the key preview, Make default and Disconnect when connected', async () => {
    render(<CatalogProviderCard entry={entry} status={connected()} isDefault={false} />);
    expect(screen.getByText('hf_…9z3k')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make default' }));
    await waitFor(() => expect(onboardingApi.setAppDefault).toHaveBeenCalledWith({ slot }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(onboardingApi.clearLlmSlot).toHaveBeenCalledWith({ slot }));
  });

  it('hides Make default when the slot is already the default', () => {
    render(<CatalogProviderCard entry={entry} status={connected()} isDefault />);
    expect(screen.queryByRole('button', { name: 'Make default' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
  });

  it('clears the key and shows an error when the save call rejects', async () => {
    onboardingApi.saveLlmConnection.mockRejectedValue(new Error('boom hf_secret'));
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_secret');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Unable to connect Hugging Face.');
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
    expect(onboardingApi.probeSlotHealth).not.toHaveBeenCalled();
  });

  it('says the key is saved when only the probe throws', async () => {
    onboardingApi.probeSlotHealth.mockRejectedValue(new Error('down'));
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_secret');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'The key is saved, but Hugging Face couldn’t be checked.'
    );
  });

  it('does not say Connected for an unauthorized slot and offers a new key', () => {
    render(<CatalogProviderCard entry={entry} status={connected('unauthorized')} isDefault={false} />);
    expect(screen.queryByText('Connected')).toBeNull();
    expect(screen.getByText('Unauthorized')).toBeTruthy();
    expect(screen.getByText('Hugging Face didn’t accept this key.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Paste a new key' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make default' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
  });

  it('shows a status dot in the header like the OpenRouter card', () => {
    const { container, rerender } = render(<CatalogProviderCard entry={entry} />);
    const dot = () => container.querySelector('.hed > .wb-inference-dot');
    expect(dot()?.className).toContain('is-off');
    rerender(<CatalogProviderCard entry={entry} status={connected()} />);
    expect(dot()?.className).toContain('is-ok');
    rerender(<CatalogProviderCard entry={entry} status={connected('unauthorized')} />);
    expect(dot()?.className).toContain('is-bad');
    rerender(<CatalogProviderCard entry={entry} status={connected('unreachable')} />);
    expect(dot()?.className).toContain('is-warn');
  });

  it('shows an error line when Make default or Disconnect rejects', async () => {
    onboardingApi.setAppDefault.mockRejectedValue(new Error('x'));
    onboardingApi.clearLlmSlot.mockRejectedValue(new Error('x'));
    render(<CatalogProviderCard entry={entry} status={connected()} isDefault={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Make default' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Unable to make this the default.');
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('Unable to disconnect.')
    );
  });
});
