import { handle, handleResult } from '../../ipc';
import { broadcast } from '../windows';
import { hostOf, onRunViews, runViews } from './runHosts';

function knownRunId(runId: unknown): string {
  if (typeof runId !== 'string' || !runId) throw new Error('A run id is required.');
  return runId;
}

function owner(runId: unknown): { id: string; host: NonNullable<ReturnType<typeof hostOf>> } {
  const id = knownRunId(runId);
  const host = hostOf(id);
  if (!host) throw new Error('That run isn’t listed.');
  return { id, host };
}

/** The durable runs' progress views and their actions (ADR 0085 §3), over every registered host. Call after the hosts register. */
export function registerRunHandlers(): void {
  onRunViews(() => broadcast('runs:changed', runViews()));
  handle('runs:list', () => runViews());
  handleResult('runs:stop', (_event, runId) => {
    const { id, host } = owner(runId);
    host.stopRun(id);
    return { success: true };
  });
  handleResult('runs:retry', async (_event, runId) => {
    const { id, host } = owner(runId);
    await host.retryRun(id);
    return { success: true };
  });
  handleResult('runs:give-up', async (_event, runId) => {
    const { id, host } = owner(runId);
    await host.giveUpRun(id);
    return { success: true };
  });
}
