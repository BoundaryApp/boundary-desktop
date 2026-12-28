import { describe, expect, it } from 'vitest';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import type { InferenceProvidersStatus } from '../../../../shared/types/onboarding';
import {
  effectiveInference,
  inProject,
  moveEffects,
  projectMarkText,
} from '../projectMove';

const project = (
  id: string,
  name: string,
  inference?: HermesProjectRecord['inference']
): HermesProjectRecord => ({
  id,
  name,
  hostPath: `/Users/ada/${id}`,
  containerPath: `/opt/projects/${id}`,
  slug: id,
  kind: 'host-folder',
  inference,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const local = project('boundary', 'Boundary', { mode: 'local', modelId: 'qwen3-32b' });
const inherits = project('site', 'Landing site', { mode: 'inherit' });
const status: InferenceProvidersStatus = {
  configured: true,
  encryptionAvailable: true,
  appDefault: 'openrouter',
  slots: {
    local: { configured: true, modelId: 'qwen3-32b' },
    openrouter: { configured: true, modelId: 'deepseek/deepseek-v3.2' },
  },
};

describe('projectMove (ADR 0024)', () => {
  it('files conversations under their project, leaving DMs out', () => {
    const threads: HermesChatThreadSummary[] = [
      { id: 'a', title: 'a', kind: 'hermes', projectId: 'boundary' },
      { id: 'b', title: 'b', kind: 'channel', projectId: 'boundary' },
      { id: 'c', title: 'c', kind: 'hermes', projectId: null },
      { id: 'd', title: 'd', kind: 'dm', projectId: 'boundary' },
      { id: 'e', title: 'e', kind: 'dm' },
    ];
    const filedIn = (projectId: string | null) => threads.filter((t) => inProject(t, projectId)).map((t) => t.id);
    expect(filedIn('boundary')).toEqual(['a', 'b']);
    expect(filedIn(null)).toEqual(['c']);
  });

  it('resolves chat override, then the project pin, then the app default', () => {
    expect(effectiveInference(local, null, status)).toMatchObject({ slot: 'local', source: 'project' });
    expect(effectiveInference(inherits, null, status)).toMatchObject({ slot: 'openrouter', source: 'app' });
    expect(effectiveInference(inherits, null, { ...status, appDefaultModel: 'qwen/qwen3-8b' })).toMatchObject({
      slot: 'openrouter',
      modelId: 'qwen/qwen3-8b',
      source: 'app',
    });
    expect(
      effectiveInference(inherits, { provider: 'local', modelId: 'qwen3-32b' }, status)
    ).toMatchObject({ slot: 'local', source: 'chat' });
  });

  it('treats a project pinned to a provider that left the catalog as unpinned, as main does', () => {
    const gone = project('gone', 'Gone', { mode: 'provider:gone' as never, modelId: 'm' });
    expect(effectiveInference(gone, null, status)).toEqual({
      slot: 'openrouter',
      modelId: 'deepseek/deepseek-v3.2',
      source: 'app',
    });
  });

  it('warns when a move sends the chat to the cloud', () => {
    const effects = moveEffects({
      agentName: 'Hermes',
      from: local,
      to: inherits,
      extraSources: 0,
      inferenceBefore: effectiveInference(local, null, status),
      inferenceAfter: effectiveInference(inherits, null, status),
    });
    expect(effects.map((e) => e.kind)).toEqual(['folder', 'sources', 'history', 'cloud']);
    expect(effects[0].text).toContain('~/site');
    expect(effects[3].text).toBe(
      'Inference moves to the cloud: OpenRouter · deepseek-v3.2. The next reply sends this chat’s history, and any files Hermes reads, to OpenRouter.'
    );
  });

  it('warns when a move sends the chat to a catalog provider', () => {
    const catalog: InferenceProvidersStatus = {
      ...status,
      appDefault: 'provider:huggingface',
      slots: { ...status.slots, 'provider:huggingface': { configured: true, modelId: 'Qwen/Qwen3-8B' } },
    };
    const effects = moveEffects({
      agentName: 'Hermes',
      from: local,
      to: inherits,
      inferenceBefore: effectiveInference(local, null, catalog),
      inferenceAfter: effectiveInference(inherits, null, catalog),
    });
    expect(effects.at(-1)).toEqual({
      kind: 'cloud',
      text: 'Inference moves to the cloud: Hugging Face · Qwen3-8B. The next reply sends this chat’s history, and any files Hermes reads, to Hugging Face.',
    });
    expect(effects.at(-1)?.text).not.toContain('OpenRouter');
  });

  it('names no company when the cloud slot is a custom endpoint', () => {
    const effects = moveEffects({
      agentName: 'Hermes',
      from: local,
      to: inherits,
      inferenceBefore: effectiveInference(local, null, status),
      inferenceAfter: { slot: 'infrastructure', modelId: 'm', source: 'app' },
    });
    expect(effects.at(-1)?.text).toMatch(/any files Hermes reads, to that provider\.$/);
  });

  it('warns when a move sends the chat to an app default that is a confidential pool', () => {
    const poolFirst: InferenceProvidersStatus = { ...status, appDefault: null, appSharedModel: { slot: 'confidential', modelId: 'qwen' } };
    expect(effectiveInference(inherits, null, poolFirst)).toEqual({ slot: 'confidential', modelId: 'qwen', source: 'app' });
    const effects = moveEffects({
      agentName: 'Hermes',
      from: local,
      to: inherits,
      inferenceBefore: effectiveInference(local, null, poolFirst),
      inferenceAfter: effectiveInference(inherits, null, poolFirst),
    });
    expect(effects.at(-1)).toEqual({
      kind: 'cloud',
      text: 'Inference moves to the cloud: Confidential · qwen. The next reply sends this chat’s history, and any files Hermes reads, to a confidential provider you added.',
    });
  });

  it("keeps the chat's own override across a move, so nothing about inference changes", () => {
    const override = { provider: 'local' as const, modelId: 'qwen3-32b' };
    const effects = moveEffects({
      agentName: 'Hermes',
      from: local,
      to: inherits,
      inferenceBefore: effectiveInference(local, override, status),
      inferenceAfter: effectiveInference(inherits, override, status),
    });
    expect(effects.at(-1)).toEqual({ kind: 'inference', text: 'Inference stays Local · qwen3-32b.' });
  });

  it('says a move to Home leaves the chat without a folder', () => {
    const effects = moveEffects({
      agentName: 'Hermes',
      from: local,
      to: null,
      inferenceBefore: null,
      inferenceAfter: null,
    });
    expect(effects[0].text).toContain('without a project folder');
  });

  it('writes the transcript line, even after a project is removed', () => {
    const base = { id: 'm', at: '2026-10-04T00:00:00.000Z' };
    expect(
      projectMarkText(
        { ...base, kind: 'moved', fromProjectId: 'boundary', toProjectId: 'site' },
        [local, inherits],
        'Hermes'
      )
    ).toBe('Moved from Boundary to Landing site · ~/site');
    expect(
      projectMarkText(
        { ...base, kind: 'moved', fromProjectId: 'gone', fromName: 'Old', toProjectId: null },
        [local],
        'Hermes'
      )
    ).toBe('Moved from Old to Home');
    expect(
      projectMarkText(
        { ...base, kind: 'folder', fromProjectId: null, toProjectId: 'boundary' },
        [local],
        'Ana'
      )
    ).toBe('Ana now works in Boundary · ~/boundary');
  });
});
