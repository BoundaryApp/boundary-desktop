import os from 'node:os';
import path from 'node:path';
import { BrowserWindow, dialog } from 'electron';
import { handle } from '../../ipc';
import { broadcast } from '../windows';
import { stopBundledMachineIfStarted } from '../containerRuntime/resolveContainerRuntime';
import { allowCommand } from '../../../shared/stackListenerCommand';
import { StackLinkKeyError } from '../stackHost/link/linkErrors';
import { stackLinkPublicKey } from '../stackHost/link/stackLinkKey';
import { closeStackHost } from '../stackHost/activeStack';
import { checkStackLocation, getStackLocationState } from '../stackHost/stackLocationCheck';
import {
  clearFinishedStackInstallJob,
  followStoredInstall,
  forgetStoredInstall,
  getStackInstallJob,
  setStackInstallJobListener,
  startStackInstall,
  stopStackInstall,
} from '../stackHost/stackInstallJob';
import { readStackHostLocation, stackLocationFixedByEnv } from '../stackHost/stackHostLocation';
import {
  ensureAssistantStackRunning,
  getAssistantStackLifecycle,
  stopAssistantStack,
} from './AssistantStackService';
import { setStoredStackHostLocation } from './AssistantStackStore';
import { switchStackLocation, type StackLocationSwitchDeps } from './stackLocationSwitch';

const switchDeps: StackLocationSwitchDeps = {
  current: () => {
    const read = readStackHostLocation();
    return 'location' in read ? read.location : null;
  },
  lifecyclePhase: () => getAssistantStackLifecycle().phase,
  stopLocalStack: () => stopAssistantStack({ quiet: true }),
  stopEngine: () => stopBundledMachineIfStarted(),
  store: setStoredStackHostLocation,
  closeHost: closeStackHost,
  startFlow: () => void ensureAssistantStackRunning(),
  reloadWindows: () => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.reload();
    }
  },
  fixedByEnv: stackLocationFixedByEnv,
  installRunning: () => getStackInstallJob()?.phase === 'running',
};

/** **Key file…**: an SSH private key on this computer, starting in `~/.ssh`. Null when cancelled. */
export async function pickStackKeyFile(): Promise<string | null> {
  const picked = await dialog.showOpenDialog({
    properties: ['openFile', 'showHiddenFiles'],
    title: 'Choose the SSH key to sign in with',
    defaultPath: path.join(os.homedir(), '.ssh'),
  });
  if (picked.canceled || picked.filePaths.length === 0) return null;
  return picked.filePaths[0];
}

/** The stack location page's calls (remote stack plan, phase 5). */
export function registerStackLocationHandlers(): void {
  setStackInstallJobListener((state) => broadcast('stack-location:job', state));

  handle('stack-location:get-state', async () => getStackLocationState(getStackInstallJob()));
  handle('stack-location:check', async (_event, { draft, confirmedFingerprint }) => {
    // A new check replaces the last one's result, a finished install's included.
    clearFinishedStackInstallJob();
    return checkStackLocation(draft, confirmedFingerprint);
  });
  handle('stack-location:start-install', async (_event, { location, kind, leaveOutModels }) => {
    const started = startStackInstall(location, { kind, leaveOutModels });
    if (started.ok === false) return { ok: false, error: started.error };
    return { ok: true, job: started.job };
  });
  handle('stack-location:follow-install', async () => {
    const started = followStoredInstall();
    if (started.ok === false) return { ok: false, error: started.error };
    return { ok: true, job: started.job };
  });
  handle('stack-location:forget-install', async () => forgetStoredInstall());
  handle('stack-location:stop-install', async () => stopStackInstall());
  handle('stack-location:switch', async (_event, location) => switchStackLocation(location, switchDeps));
  handle('stack-location:pick-key-file', async () => pickStackKeyFile());
  handle('stack-location:link-key', async () => {
    try {
      const publicKey = await stackLinkPublicKey();
      return { ok: true, publicKey, allowCommand: allowCommand(publicKey, os.hostname()) };
    } catch (error) {
      if (error instanceof StackLinkKeyError) return { ok: false, error: error.message };
      throw error;
    }
  });
}
