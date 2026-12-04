import type { ConfidentialService } from './confidentialService';

let current: ConfidentialService | null = null;

/** Set at start-up when the pool is on, so code outside start-up can reach the app's service. */
export function setAppConfidentialService(service: ConfidentialService | null): void {
  current = service;
}

/** The app's confidential service, or null when the pool is off in this build. */
export function getAppConfidentialService(): ConfidentialService | null {
  return current;
}
