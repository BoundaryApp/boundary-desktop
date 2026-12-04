import { compareVersions } from './updateFeed';

/**
 * Record the highest version that has opened this data, so a later build can refuse to run on
 * data newer than it understands. A version that was never recorded can't be checked.
 */
export function recordDataVersion(
  store: { get: (key: 'dataVersion') => unknown; set: (key: 'dataVersion', value: string) => void },
  version: string
): void {
  const recorded = store.get('dataVersion');
  if (typeof recorded !== 'string' || (compareVersions(version, recorded) ?? 0) > 0) {
    store.set('dataVersion', version);
  }
}
