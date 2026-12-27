import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DiscoveredLocalLlm } from '../../../shared/types/onboarding';
import { LocalLlmDiscoveryCards } from '../LocalLlmDiscoveryCards';

const idleOllama: DiscoveredLocalLlm = {
  runtime: 'ollama',
  displayName: 'Ollama',
  baseUrl: 'http://127.0.0.1:11434/v1',
  models: [{ id: 'qwen3:14b', loaded: false }],
};

describe('LocalLlmDiscoveryCards', () => {
  it('offers a downloaded Ollama model that is not loaded, and says it is loading while the check runs', async () => {
    let finish: () => void = () => {};
    const onUseEndpoint = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    render(<LocalLlmDiscoveryCards endpoints={[idleOllama]} onUseEndpoint={onUseEndpoint} />);

    expect(screen.getByText('Model: qwen3:14b (not loaded)')).toBeTruthy();
    const use = screen.getByRole('button', { name: 'Use Ollama' });
    expect(use).toHaveProperty('disabled', false);
    expect(screen.queryByRole('status')).toBeNull();

    fireEvent.click(use);

    expect(onUseEndpoint).toHaveBeenCalledWith(idleOllama, 'qwen3:14b');
    expect(screen.getByRole('status').textContent).toBe(
      'Loading qwen3:14b. The first answer can take a minute.'
    );

    finish();
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('preselects the loaded model and shows no loading notice for it', () => {
    const onUseEndpoint = vi.fn(() => new Promise<void>(() => {}));
    const endpoint: DiscoveredLocalLlm = {
      ...idleOllama,
      models: [
        { id: 'mistral:7b', loaded: false },
        { id: 'llama3:latest', loaded: true },
      ],
    };
    render(<LocalLlmDiscoveryCards endpoints={[endpoint]} onUseEndpoint={onUseEndpoint} />);

    fireEvent.click(screen.getByRole('button', { name: 'Use Ollama' }));

    expect(onUseEndpoint).toHaveBeenCalledWith(endpoint, 'llama3:latest');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('asks for a download when the server has no models', () => {
    render(
      <LocalLlmDiscoveryCards endpoints={[{ ...idleOllama, models: [] }]} onUseEndpoint={vi.fn()} />
    );

    expect(screen.getByText('Download a model in Ollama, then it will appear here.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use Ollama' })).toHaveProperty('disabled', true);
  });
});
