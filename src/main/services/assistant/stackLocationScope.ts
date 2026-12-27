import { readStackHostLocation } from '../stackHost/stackHostLocation';
import { resolveActiveAssistantRoot } from './resolveAssistantRoot';

/**
 * The journal's key for the stack location runs act on, so a run stays with its stack: `none`
 * when no location can be read, `ssh:<location>` for a stack host, `local:<root>` on this computer.
 */
export function stackLocationScope(): string {
  const read = readStackHostLocation();
  if ('error' in read) return 'none';
  if (read.location.kind !== 'local') return `ssh:${JSON.stringify(read.location)}`;
  try {
    return `local:${resolveActiveAssistantRoot()}`;
  } catch {
    return 'none';
  }
}
