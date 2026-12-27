import type { DiscoveredLocalLlm } from './types/onboarding';
import { joinNames } from './utils/format';

/*
 * Any downloaded model can be adopted, loaded or not. Ollama unloads a model after about five
 * idle minutes, so "loaded" says little about the person's setup, and adoption proves the model
 * works by sending it a chat request, which loads it. A loaded model is still preselected, and
 * main requires one only when the caller names no model.
 */

export function hasLoadedLocalLlmModel(endpoint: DiscoveredLocalLlm): boolean {
  return endpoint.models.some((model) => model.loaded);
}

export function preferredLocalLlmModelId(endpoint: DiscoveredLocalLlm): string | undefined {
  return endpoint.models.find((model) => model.loaded)?.id ?? endpoint.models[0]?.id;
}

/** Shown on Setup and Inference while adoption checks a model that isn't loaded. */
export function localLlmLoadingNotice(modelId: string): string {
  return `Loading ${modelId}. The first answer can take a minute.`;
}

export function formatLocalLlmNames(endpoints: DiscoveredLocalLlm[]): string {
  const names = [...new Set(endpoints.map((endpoint) => endpoint.displayName))];
  return joinNames(names);
}
