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
import { isFeatureFlagOn } from '../../featureFlags';
import { getSignupRunHost } from '../providerSignup/signupRunHost';
import { requestHostBridgeApproval, watchHostBridgeStop } from './approvals';
import { randomUUID } from 'node:crypto';
import { getHostCallAttribution, getHostChanges, getHostRestoreArea, hostRunDenyPaths } from './hostChangeServices';
import { appendAudit, trimForAudit } from './auditLog';
import { currentHostRunRefusal, hostChangesAvailable } from './hostAccess';
import { runHostCommand } from './hostRunner';
import { execFile } from 'node:child_process';
import { classifySystemRun } from './hostRunSystem';
import { runSystemCommand } from './hostRunSystemRunner';
import { APP_ID } from '../../../shared/buildIdentity';
import { predictWrites } from './hostRunPredict';
import { realPredictFs } from './hostRunPredictFs';
import { volumeOf } from './volumes';
import { planLinuxWrites, realLandlockFs } from './hostRunLandlock';
import { HOST_RUN_DENY_EXEC, HOST_RUN_DENY_EXEC_LINUX, HOST_RUN_DENY_MACH } from './hostRunPaths';
import { addHostBridgeGrant, hasHostBridgeGrant } from './hostBridgeStore';
import { ELEVATED_RUNS_CHECKED, notificationFailureMessage, type AgentAppSource, type HostToolDeps } from './hostTools';
import { isRecord } from '../../../shared/utils/isRecord';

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

/** Set by the plan run host. Until one is, no step is in flight. */
let stepReporter: HostToolDeps['reportStep'] = () => ({ ok: false, message: 'No plan step is running.' });

export function setStepReporter(reporter: HostToolDeps['reportStep']): void {
  stepReporter = reporter;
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

/** `plutil -convert json` of a plist, or null on any failure. No shell: the path is one argument. */
function readPlistJson(file: string): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    execFile('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { maxBuffer: 1024 * 1024, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const parsed: unknown = JSON.parse(stdout);
        resolve(isRecord(parsed) ? parsed : null);
      } catch {
        resolve(null);
      }
    });
  });
}

export const hostToolDeps: HostToolDeps = {
  hasGrant: (capability, resource) => hasHostBridgeGrant(capability, resource),
  addGrant: (capability, resource, expiresAt) => addHostBridgeGrant(capability, resource, expiresAt ?? null),
  requestApproval: (request, timeoutMs) => requestHostBridgeApproval(request, timeoutMs),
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
  recordSignupReport: (runId, report) => getSignupRunHost().report(runId, report),
  stepPlansOn: () => isFeatureFlagOn('BOUNDARY_STEP_PLANS'),
  reportStep: (report) => stepReporter(report),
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
    realCwd: async (cwd) => {
      try {
        return await fs.promises.realpath(cwd);
      } catch {
        return null;
      }
    },
    denyPaths: () => hostRunDenyPaths(),
    predict: (command, cwd, denyPaths) => predictWrites(command, { cwd, home: os.homedir(), denyPaths, fs: realPredictFs }),
    run: (request, denyPaths) =>
      runHostCommand(request, {
        home: os.homedir(),
        user: os.userInfo().username,
        scratchRoot: hostRunScratchRoot(),
        limits:
          process.platform === 'linux'
            ? { denyPaths, denyExec: HOST_RUN_DENY_EXEC_LINUX, denyMach: [] }
            : { denyPaths, denyExec: HOST_RUN_DENY_EXEC, denyMach: HOST_RUN_DENY_MACH },
      }),
    classifySystem: (command, cwd) =>
      classifySystemRun(command, {
        platform: process.platform,
        ownBundleId: APP_ID,
        fs: {
          realpath: (p) => fs.promises.realpath(path.resolve(cwd, p)),
          stat: async (p) => {
            const st = await fs.promises.stat(path.resolve(cwd, p));
            return { uid: st.uid, mode: st.mode, isFile: st.isFile() };
          },
          exists: async (p) => {
            try {
              await fs.promises.access(path.resolve(cwd, p));
              return true;
            } catch {
              return false;
            }
          },
        },
        readPlist: (p) => readPlistJson(path.resolve(cwd, p)),
      }),
    runSystem: (request) =>
      runSystemCommand(
        { ...request, signal: request.signal ?? new AbortController().signal },
        {
          home: os.homedir(),
          user: os.userInfo().username,
          scratchRoot: hostRunScratchRoot(),
          limits: { denyPaths: hostRunDenyPaths(), denyExec: HOST_RUN_DENY_EXEC, denyMach: HOST_RUN_DENY_MACH },
        }
      ),
    elevatedRuns: ELEVATED_RUNS_CHECKED,
    ...(process.platform === 'linux'
      ? {
          unlimitableWrite: async (writes, denyPaths) => {
            const plan = await planLinuxWrites(writes, realLandlockFs, denyPaths);
            return plan.ok === false ? plan.path : null;
          },
        }
      : {}),
    platform: process.platform,
    consequenceDeps: () => ({
      home: os.homedir(),
      size: async (p) => {
        try {
          const st = await fs.promises.lstat(p);
          return st.isDirectory() ? null : st.size;
        } catch {
          return null;
        }
      },
      volumeOf: (p) => volumeOf(p),
    }),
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
