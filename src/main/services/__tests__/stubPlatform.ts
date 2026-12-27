import { onTestFinished } from 'vitest';

/** Runs the rest of the current test as if on `platform`. For code that reads it when called. */
export function stubPlatform(platform: NodeJS.Platform): void {
  const before = process.platform;
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', { configurable: true, value: before });
  });
}
