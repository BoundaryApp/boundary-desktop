import { boundaryComposeProfileArgs } from '../../addons/addonComposeState';
import { errorName } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import type { StackFiles } from '../../stackHost/types';
import { getStoredAssistantPorts } from '../AssistantStackStore';
import { OPENCODE_CONFIG_REL } from '../applyLlmToProjectEnv';
import { enqueueFolderRemount } from '../hermes/projectMountState';
import { runBoundaryCompose } from '../stackCompose';
import { waitUntilCodingAgentUp } from '../stackRecreate';
import { codingAgentBusy } from './codingAgentBusy';
import { folderContainersChanged } from './folderContainersRuntime';
import { openCodeClient } from './openCodeClient';

/**
 * Brings a running OpenCode onto the config Boundary wrote.
 *
 * OpenCode reads its config when it opens a folder and keeps it for that folder. It watches the
 * file's folder for changes, which doesn't report writes to a mounted file, so folders it has
 * open need a reload. A container whose mount was lost can't read the file at all and is
 * recreated. That is the state Boundary 0.0.1 to 0.0.2-rc.2 left behind, by replacing the file.
 *
 * Both wait while a coding task runs: a reload cancels its open permission requests and a
 * recreate ends it. The next apply then tries again.
 */

/** Printed when the container has no such file, so a stopped container (exec fails) differs. */
const UNREADABLE = 'boundary:config-unreadable';
const RELOAD_TIMEOUT_MS = 15_000;

export interface OpenCodeRefreshDeps {
  /** The config as the running container reads it, or null when it can't. Rejects when it isn't running. */
  readInContainer(): Promise<string | null>;
  busy(): Promise<boolean>;
  reload(): Promise<void>;
  recreate(): Promise<void>;
}

const liveDeps: OpenCodeRefreshDeps = {
  async readInContainer() {
    const { stdout } = await runBoundaryCompose(
      ['exec', '-T', 'opencode', 'sh', '-c', `cat /etc/opencode/opencode.json 2>/dev/null || echo ${UNREADABLE}`],
      { timeout: 30_000 }
    );
    return stdout.trim() === UNREADABLE ? null : stdout;
  },
  busy: async () => (await codingAgentBusy()).busy,
  async reload() {
    const { base, headers, fetchFn } = await openCodeClient();
    const response = await fetchFn(`${base}/api/location/reload`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(RELOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`OpenCode answered ${response.status} to a reload`);
  },
  async recreate() {
    await runBoundaryCompose(
      [...(await boundaryComposeProfileArgs()), 'up', '-d', '--no-deps', '--force-recreate', 'opencode'],
      { timeout: 180_000 }
    );
    await waitUntilCodingAgentUp(getStoredAssistantPorts());
  },
};

/** True until a check has found OpenCode on the current config, and again after each change. */
let owed = true;

export function resetOpenCodeRefreshForTests(): void {
  owed = true;
}

/**
 * Called after each apply; `changed` says whether it wrote the config. Does nothing once OpenCode
 * is known to be current. A failure is logged and never fails the apply.
 */
export async function refreshOpenCodeConfig(
  files: StackFiles,
  changed: boolean,
  deps: OpenCodeRefreshDeps = liveDeps
): Promise<void> {
  if (changed) folderContainersChanged();
  owed ||= changed;
  if (!owed) return;
  try {
    const wanted = await files.readText('stack', OPENCODE_CONFIG_REL);
    if (wanted === null) return;
    const seen = await deps.readInContainer();
    const current = seen !== null && seen.trim() === wanted.trim();
    if (await deps.busy()) {
      persistDebugLog('assistant-stack', 'OpenCode config refresh waits for a coding task', { current });
      return;
    }
    if (current) {
      await deps.reload();
      owed = false;
      return;
    }
    persistDebugLog('assistant-stack', 'OpenCode cannot read its current config; recreating it', {
      readable: seen !== null,
    });
    // In the remount queue, so it never overlaps another recreate of the same service.
    const result = await enqueueFolderRemount(async () => {
      // A task may have started while this waited its turn.
      if (await deps.busy()) return { success: false, error: 'busy' };
      await deps.recreate();
      return { success: true };
    });
    if (result.success) owed = false;
    persistDebugLog('assistant-stack', 'OpenCode recreate for its config finished', { success: result.success });
  } catch (error) {
    // Not running, or an OpenCode 1.x without the reload path. A start mounts and reads it afresh.
    persistDebugLog('assistant-stack', 'OpenCode config refresh skipped', { error: errorName(error) });
  }
}
