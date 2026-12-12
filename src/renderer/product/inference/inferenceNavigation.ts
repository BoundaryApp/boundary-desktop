import { createAppEvent } from '../../lib/appEvent';

/**
 * Open Inference, at a person's row in From your Circles when `person` names their identity, or
 * with the Confidential providers add sheet open when `addConfidentialProvider` is set.
 */
export interface OpenInferenceRequest {
  person?: string;
  addConfidentialProvider?: boolean;
}

const openInferenceEvent = createAppEvent<OpenInferenceRequest>('boundary:open-inference');

/** Ask the ready shell to show Inference: links about a model land there (ADR 0043 §6). */
export function openInference(request: OpenInferenceRequest = {}): void {
  openInferenceEvent.send(request);
}

export const useOpenInferenceRequests = openInferenceEvent.useListener;
