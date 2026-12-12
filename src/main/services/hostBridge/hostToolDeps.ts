import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, type BrowserWindow, clipboard, Notification, shell } from 'electron';
import { showMainWindow } from '../windows';
import { hasCalendarAccounts } from '../assistant/calendar/calendarStore';
import { builtinAgentDisplayName } from '../assistant/hermes/hermesAgentStore';
import { heldNotification } from '../notifications';
import { pickPaths } from '../openDialog';
import { pickSavePathIn } from '../saveDialog';
import { persistDebugLog } from '../../persistDebugLog';
import { loggedDialog } from './dialogLog';
import { getSignupRuns } from '../providerSignup/signupRuns';
import { requestHostBridgeApproval, watchHostBridgeStop } from './approvals';
import { randomUUID } from 'node:crypto';
import { getHostCallAttribution, getHostChanges, getHostRestoreArea, hostRunDenyPaths } from './hostChangeServices';
import { appendAudit, trimForAudit } from './auditLog';
import { currentHostRunRefusal, hostChangesAvailable } from './hostAccess';
import { runHostCommand } from './hostRunner';
import { predictWrites } from './hostRunPredict';
import { realPredictFs } from './hostRunPredictFs';
import { planLinuxWrites, realLandlockFs } from './hostRunLandlock';
import { HOST_RUN_DENY_EXEC, HOST_RUN_DENY_EXEC_LINUX, HOST_RUN_DENY_MACH } from './hostRunPaths';
import { addHostBridgeGrant, hasHostBridgeGrant } from './hostBridgeStore';
import { notificationFailureMessage, type AgentAppSource, type HostToolDeps } from './hostTools';

/** What the host tools reach on this machine: grants, approvals, Electron's dialogs, files, the audit log. */

const NOTIFICATION_CONFIRM_MS = 5_000;

/** Seatbelt matches real paths, so resolve symlinks where the path exists. */
function realPath(entry: string): string {
  try {
    return fs.realpathSync.native(entry);
  } catch {
    return entry;
  }
}

/**
 * Bring the main window forward, re-opening it if it was closed, so a native dialog isn't
 * hidden behind another app.
 */
async function dialogParent(): Promise<BrowserWindow | null> {
  return (await showMainWindow()) ?? null;
}

/**
 * Set at registration. The source reads the stack's services, which start the bridge, so
 * importing it here would close an import cycle through the bridge service.
 */
let agentAppSource: AgentAppSource = {
  check: async () => ({ ok: false, reason: "This tool isn't available yet." }),
  status: async () => ({}),
  problems: () => [],
};

export function setAgentAppSource(source: AgentAppSource): void {
  agentAppSource = source;
}

/**
 * Where `host_run` makes scratch folders. On Linux `/tmp` is shared with other users, so the
 * per-user runtime folder (mode 0700) is used, or the cache folder when there is none.
 */
function hostRunScratchRoot(): string {
  const name = `${app.getName()}-host-run`;
  if (process.platform !== 'linux') return path.join(app.getPath('temp'), name);
  const runtime = process.env.XDG_RUNTIME_DIR;
  return runtime && path.isAbsolute(runtime) ? path.join(runtime, name) : path.join(os.homedir(), '.cache', name);
}

export const hostToolDeps: HostToolDeps = {
  hasGrant: (capability, resource) => hasHostBridgeGrant(capability, resource),
  addGrant: (capability, resource, expiresAt) => addHostBridgeGrant(capability, resource, expiresAt ?? null),
  requestApproval: (request) => requestHostBridgeApproval(request),
  watchTurnStop: () => watchHostBridgeStop(),
  showNotification: (title, body) =>
    new Promise((resolve, reject) => {
      if (!Notification.isSupported()) {
        reject(new Error('Notifications are not supported on this system.'));
        return;
      }
      // Held until closed (or ten minutes): an unreferenced Notification can be collected
      // before macOS shows it, and the call still looks successful.
      const { notification, release } = heldNotification({ title, body });
      const unconfirmed = setTimeout(() => resolve('unconfirmed'), NOTIFICATION_CONFIRM_MS);
      notification.once('show', () => {
        clearTimeout(unconfirmed);
        resolve('shown');
      });
      notification.once('failed', (_event, error) => {
        clearTimeout(unconfirmed);
        release();
        // A dev build runs as Electron.app, which is the name System Settings shows.
        reject(new Error(notificationFailureMessage(error, app.isPackaged ? app.getName() : 'Electron')));
      });
      notification.show();
    }),
  openExternal: (url) => shell.openExternal(url),
  readClipboard: () => clipboard.readText(),
  writeClipboard: (text) => clipboard.writeText(text),
  pickFiles: async ({ message, multiple, extensions }) => {
    const options: Electron.OpenDialogOptions = {
      title: `Choose files for ${builtinAgentDisplayName()}`,
      message,
      buttonLabel: `Give to ${builtinAgentDisplayName()}`,
      properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      ...(extensions.length ? { filters: [{ name: extensions.join(', '), extensions }] } : {}),
    };
    const parent = await dialogParent();
    return loggedDialog(persistDebugLog, 'pick_files', async () => (await pickPaths(parent, options)) ?? [], (paths) => paths.length > 0);
  },
  chooseSavePath: async ({ defaultName }) => {
    const options: Electron.SaveDialogOptions = {
      title: `Save a file from ${builtinAgentDisplayName()}`,
      message: `${builtinAgentDisplayName()} wants to save this file. Choose where, or cancel.`,
      defaultPath: path.join(app.getPath('downloads'), defaultName),
      buttonLabel: 'Save',
    };
    const parent = await dialogParent();
    return loggedDialog(persistDebugLog, 'write_file', () => pickSavePathIn(parent, options), (target) => target !== null);
  },
  fileSize: async (filePath) => {
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile() ? stat.size : null;
    } catch {
      return null;
    }
  },
  readFile: (filePath) => fs.promises.readFile(filePath),
  writeFile: (filePath, content) => fs.promises.writeFile(filePath, content, 'utf8'),
  now: () => Date.now(),
  calendarConnected: () => hasCalendarAccounts(),
  recordSignupReport: (runId, report) => getSignupRuns().report(runId, report),
  agentApp: {
    check: () => agentAppSource.check(),
    status: () => agentAppSource.status(),
    problems: () => agentAppSource.problems(),
  },
  hostRun: {
    refusal: currentHostRunRefusal,
    home: () => os.homedir(),
    isFolder: async (cwd) => {
      try {
        return (await fs.promises.stat(cwd)).isDirectory();
      } catch {
        return false;
      }
    },
    predict: (command, cwd) =>
      predictWrites(command, { cwd, home: os.homedir(), denyPaths: hostRunDenyPaths(), fs: realPredictFs }),
    run: (request) =>
      runHostCommand(request, {
        home: os.homedir(),
        user: os.userInfo().username,
        scratchRoot: hostRunScratchRoot(),
        limits:
          process.platform === 'linux'
            ? { denyPaths: hostRunDenyPaths(), denyExec: HOST_RUN_DENY_EXEC_LINUX, denyMach: [] }
            : { denyPaths: hostRunDenyPaths(), denyExec: HOST_RUN_DENY_EXEC, denyMach: HOST_RUN_DENY_MACH },
      }),
    ...(process.platform === 'linux'
      ? {
          unlimitableWrite: async (writes) => {
            const plan = await planLinuxWrites(writes, realLandlockFs, hostRunDenyPaths());
            return plan.ok === false ? plan.path : null;
          },
        }
      : {}),
  },
  changes: {
    available: hostChangesAvailable,
    claim: (args, at) => getHostCallAttribution().claim(args, at),
    get restore() {
      return getHostRestoreArea();
    },
    begin: (entry) => getHostChanges().begin(entry),
    finish: (id, owner) => getHostChanges().finish(id, owner),
    discard: (id) => getHostChanges().discard(id),
    resolvePath: async (p) => {
      try {
        return await fs.promises.realpath(p);
      } catch {
        return path.join(realPath(path.dirname(p)), path.basename(p));
      }
    },
    newId: () => randomUUID(),
  },
  audit: (entry) => appendAudit({ ...entry, args: trimForAudit(entry.args) }),
  agentName: () => builtinAgentDisplayName(),
};
