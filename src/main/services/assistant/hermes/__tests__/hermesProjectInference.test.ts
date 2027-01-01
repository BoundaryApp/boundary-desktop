import { beforeEach, describe, expect, it } from 'vitest';
import { MANUAL_LLM_CAPABILITIES, OAUTH_LLM_CAPABILITIES } from '../../../../../shared/llmConnectionDefaults';
import {
  clearOpenAiConfig,
  saveLlmConnection,
  saveLocalLlmEndpoint,
} from '../../../onboarding/OpenAiOnboardingStore';
import { setConversationProjectId } from '../hermesChatProjects';
import { beginRunningTurn, resetRunningTurnsForTests } from '../hermesRunningTurns';
import {
  clearProjectInferenceForProvider,
  patchHermesProject,
  retargetProjectInferenceModel,
} from '../hermesProjects';
import {
  getStoredHermesProject,
  resetHermesProjectsStoreForTests,
  setActiveHermesProjectId,
  upsertStoredHermesProject,
} from '../hermesProjectStore';

function seedProject() {
  upsertStoredHermesProject({
    id: 'p1',
    name: 'Job Search',
    hostPath: '/tmp/job',
    containerPath: '/opt/projects/job',
    slug: 'job',
    kind: 'host-folder',
    inference: { mode: 'inherit' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  setActiveHermesProjectId('p1');
}

describe('patchHermesProject', () => {
  beforeEach(async () => {
    await clearOpenAiConfig();
    resetHermesProjectsStoreForTests();
    seedProject();
  });

  it('keeps Private when the pin changes, and only an explicit false turns it off', async () => {
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
    await patchHermesProject({ projectId: 'p1', inference: { mode: 'inherit', privacyLocalOnly: true } });
    await patchHermesProject({ projectId: 'p1', inference: { mode: 'local' } });
    expect(getStoredHermesProject('p1')?.inference?.privacyLocalOnly).toBe(true);
    await patchHermesProject({ projectId: 'p1', inference: { mode: 'inherit' } });
    expect(getStoredHermesProject('p1')?.inference?.privacyLocalOnly).toBe(true);
    await patchHermesProject({ projectId: 'p1', inference: { mode: 'inherit', privacyLocalOnly: false } });
    expect(getStoredHermesProject('p1')?.inference?.privacyLocalOnly).toBe(false);
  });

  describe('Allow level B', () => {
    const allowB = () => getStoredHermesProject('p1')?.inference?.allowConfidentialLevelB;

    beforeEach(async () => {
      await saveLocalLlmEndpoint({
        runtime: 'ollama',
        endpointUrl: 'http://127.0.0.1:11434/v1/',
        modelId: 'qwen3:14b',
      });
      await patchHermesProject({
        projectId: 'p1',
        inference: { mode: 'inherit', privacyLocalOnly: true, allowConfidentialLevelB: true },
      });
    });

    it('survives a pin change that leaves it out, and only an explicit false turns it off', async () => {
      expect(allowB()).toBe(true);
      await patchHermesProject({ projectId: 'p1', inference: { mode: 'local' } });
      expect(getStoredHermesProject('p1')?.inference).toEqual({
        mode: 'local',
        modelId: 'qwen3:14b',
        privacyLocalOnly: true,
        allowConfidentialLevelB: true,
      });
      await patchHermesProject({ projectId: 'p1', inference: { mode: 'inherit' } });
      expect(allowB()).toBe(true);
      await patchHermesProject({ projectId: 'p1', inference: { mode: 'inherit', allowConfidentialLevelB: false } });
      expect(allowB()).toBe(false);
    });

    it('is cleared when Private turns off', async () => {
      await patchHermesProject({ projectId: 'p1', inference: { mode: 'inherit', privacyLocalOnly: false } });
      expect(getStoredHermesProject('p1')?.inference).toEqual({ mode: 'inherit', privacyLocalOnly: false });
    });

    it('survives a reset for a disconnected provider and a retarget to a new model', async () => {
      await patchHermesProject({ projectId: 'p1', inference: { mode: 'local' } });
      retargetProjectInferenceModel('local', 'qwen3:32b');
      expect(getStoredHermesProject('p1')?.inference).toMatchObject({
        modelId: 'qwen3:32b',
        allowConfidentialLevelB: true,
      });
      clearProjectInferenceForProvider('local');
      expect(getStoredHermesProject('p1')?.inference).toEqual({
        mode: 'inherit',
        privacyLocalOnly: true,
        allowConfidentialLevelB: true,
      });
    });
  });

  it('refuses to turn on Private while a reply in the project runs', async () => {
    setConversationProjectId(['s1'], 'p1');
    beginRunningTurn('r1', ['s1'], null);
    const result = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'inherit', privacyLocalOnly: true },
    });
    resetRunningTurnsForTests();
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('still running') });
    expect(getStoredHermesProject('p1')?.inference?.privacyLocalOnly).toBeUndefined();
  });

  it('turns on Private while a message in the project only waits', async () => {
    setConversationProjectId(['s1'], 'p1');
    beginRunningTurn('r1', ['s1'], null, 'held');
    const result = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'inherit', privacyLocalOnly: true },
    });
    resetRunningTurnsForTests();
    expect(result).toMatchObject({ success: true });
    expect(getStoredHermesProject('p1')?.inference?.privacyLocalOnly).toBe(true);
  });

  it('pins a configured provider and clears back to inherit', async () => {
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
    const pinned = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'local' },
    });
    expect(pinned.success).toBe(true);
    expect(pinned.project?.inference).toEqual({
      mode: 'local',
      modelId: 'qwen3:14b',
    });

    const cleared = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'inherit' },
    });
    expect(cleared.success).toBe(true);
    expect(cleared.project?.inference).toEqual({ mode: 'inherit' });
  });

  it('keeps fallbacks on a pin, dropping the pinned entry and clearing them on inherit', async () => {
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    const pinned = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'local', fallbacks: [{ slot: 'local' }, { slot: 'openrouter' }] },
    });
    expect(pinned.project?.inference).toEqual({
      mode: 'local',
      modelId: 'qwen3:14b',
      fallbacks: [{ slot: 'openrouter' }],
    });
    const cleared = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'inherit', fallbacks: [{ slot: 'openrouter' }] },
    });
    expect(cleared.project?.inference).toEqual({ mode: 'inherit' });
  });

  it('rejects a fallback that is not connected', async () => {
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
    const result = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'local', fallbacks: [{ slot: 'openrouter' }] },
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/connect that provider/i);
    expect(getStoredHermesProject('p1')?.inference?.mode).toBe('inherit');
  });

  it('pins a configured catalog slot', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://router.huggingface.co/v1',
      apiKey: 'hf-key',
      modelId: 'hf-model',
      provider: 'manual',
      capabilities: MANUAL_LLM_CAPABILITIES,
      slot: 'provider:huggingface',
    });
    const pinned = await patchHermesProject({ projectId: 'p1', inference: { mode: 'provider:huggingface' } });
    expect(pinned.success).toBe(true);
    expect(getStoredHermesProject('p1')?.inference).toEqual({ mode: 'provider:huggingface', modelId: 'hf-model' });
  });

  it('refuses a pin on a provider that left the catalog', async () => {
    const result = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'provider:gone' as never, modelId: 'm' },
    });
    expect(result).toMatchObject({ success: false, error: 'Invalid inference mode.' });
    expect(getStoredHermesProject('p1')?.inference?.mode).toBe('inherit');
  });

  it('refuses a pin whose mode is not a string', async () => {
    const result = await patchHermesProject({ projectId: 'p1', inference: { mode: 42 as never, modelId: 'm' } });
    expect(result).toMatchObject({ success: false, error: 'Invalid inference mode.' });
    expect(getStoredHermesProject('p1')?.inference?.mode).toBe('inherit');
  });

  it('rejects a pin when the slot is not connected', async () => {
    const result = await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'openrouter', modelId: 'anthropic/claude-sonnet-4' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not connected/i);
    expect(getStoredHermesProject('p1')?.inference?.mode).toBe('inherit');
  });

  it('resets pins for a disconnected provider', async () => {
    await saveLocalLlmEndpoint({
      runtime: 'ollama',
      endpointUrl: 'http://127.0.0.1:11434/v1/',
      modelId: 'qwen3:14b',
    });
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'openrouter', modelId: 'anthropic/claude-sonnet-4' },
    });
    clearProjectInferenceForProvider('openrouter');
    expect(getStoredHermesProject('p1')?.inference?.mode).toBe('inherit');
  });

  it('moves pins for a provider to its newly saved model', async () => {
    await saveLlmConnection({
      endpointUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      capabilities: OAUTH_LLM_CAPABILITIES,
    });
    await patchHermesProject({
      projectId: 'p1',
      inference: { mode: 'openrouter', privacyLocalOnly: false },
    });
    retargetProjectInferenceModel('openrouter', 'anthropic/claude-sonnet-4.5');
    expect(getStoredHermesProject('p1')?.inference).toEqual({
      mode: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4.5',
      privacyLocalOnly: false,
    });
    retargetProjectInferenceModel('local', 'qwen3:14b');
    expect(getStoredHermesProject('p1')?.inference?.modelId).toBe('anthropic/claude-sonnet-4.5');
  });
});
