import React, { useState } from 'react';
import type { DiscoveredLocalLlm, DiscoveredLocalLlmModel } from '../../shared/types/onboarding';
import { localLlmLoadingNotice, preferredLocalLlmModelId } from '../../shared/localLlm';
import { Button } from '../components/ui/button';
import { Pill } from '../components/ui/badge';
import { ChoiceRow } from './ChoiceRow';
import { ModelPicker } from './ModelPicker';
import { THIS_HOST } from '../product/thisHost';

function modelLabel(model: DiscoveredLocalLlmModel): string {
  return `${model.id} (${model.loaded ? 'loaded' : 'not loaded'})`;
}

interface LocalLlmDiscoveryCardsProps {
  endpoints: DiscoveredLocalLlm[];
  onUseEndpoint: (endpoint: DiscoveredLocalLlm, modelId: string) => Promise<void>;
}

export const LocalLlmDiscoveryCards: React.FC<LocalLlmDiscoveryCardsProps> = ({
  endpoints,
  onUseEndpoint,
}) => {
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null);
  const [selectedModels, setSelectedModels] = useState<Record<string, string>>({});

  if (endpoints.length === 0) return null;

  return (
    <div className="flex flex-col gap-3">
      {endpoints.map((endpoint) => {
        const isSelected = selectedUrl === endpoint.baseUrl;
        const canAdopt = endpoint.models.length > 0;
        const defaultModelId = preferredLocalLlmModelId(endpoint) ?? '';
        const selectedModelId = selectedModels[endpoint.baseUrl] ?? defaultModelId;
        const selectedModel = endpoint.models.find((model) => model.id === selectedModelId);

        return (
          <ChoiceRow
            key={endpoint.baseUrl}
            title={`${endpoint.displayName} on ${THIS_HOST}`}
            badge={
              <Pill variant={canAdopt ? 'ok' : 'warn'} dot>
                {canAdopt ? 'Detected' : 'No models'}
              </Pill>
            }
            description={
              <span className="break-all font-mono">{endpoint.baseUrl}</span>
            }
            action={
              <Button
                type="button"
                variant="secondary"
                disabled={isSelected || !canAdopt || !selectedModelId}
                onClick={() => {
                  setSelectedUrl(endpoint.baseUrl);
                  void onUseEndpoint(endpoint, selectedModelId).finally(() => setSelectedUrl(null));
                }}
              >
                {isSelected ? 'Connecting…' : `Use ${endpoint.displayName}`}
              </Button>
            }
          >
            {endpoint.models.length > 1 ? (
              <ModelPicker
                models={endpoint.models.map((model) => ({
                  id: model.id,
                  displayName: modelLabel(model),
                }))}
                selectedModelId={selectedModelId}
                onSelect={(modelId) =>
                  setSelectedModels((current) => ({ ...current, [endpoint.baseUrl]: modelId }))
                }
                label="Model"
              />
            ) : null}
            <div className="space-y-1 text-xs text-fg-muted">
              {endpoint.models.length === 1 && <p>Model: {modelLabel(endpoint.models[0])}</p>}
              {!canAdopt && (
                <p>Download a model in {endpoint.displayName}, then it will appear here.</p>
              )}
              {isSelected && selectedModel && !selectedModel.loaded && (
                <p role="status">{localLlmLoadingNotice(selectedModel.id)}</p>
              )}
            </div>
            <p className="text-xs text-fg-faint">
              A local model shares memory and GPU with the assistant on this machine.
            </p>
          </ChoiceRow>
        );
      })}
    </div>
  );
};
