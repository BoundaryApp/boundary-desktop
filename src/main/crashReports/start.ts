import { errorName } from '../../shared/utils/errorText';
import { reportProcessesGone, type CaptureMessage, type ProcessGoneEvents } from './processGone';
import type { CrashReportsSetting } from './setting';
import { scrubEvent, type ScrubbableEvent } from './scrub';

/**
 * SDK defaults that would send more than errors: native minidumps (process memory), local
 * variable values, breadcrumbs from console, Electron events and network requests, screenshots,
 * event-loop-block reports and release-health session pings. ChildProcess is dropped because
 * reportProcessesGone replaces it: its messages quote the process and reason, which the scrubber
 * hides, and it leaves crashes to the minidumps.
 */
export const DROPPED_INTEGRATIONS: readonly string[] = [
  'SentryMinidump',
  'ElectronMinidump',
  'LocalVariablesAsync',
  'Console',
  'ElectronBreadcrumbs',
  'ElectronNet',
  'Screenshots',
  'RendererEventLoopBlock',
  'MainProcessSession',
  'ChildProcess',
];

let active = false;

/** True once Sentry has started this launch. */
export function crashReportsActive(): boolean {
  return active;
}

export function resetCrashReportsForTests(): void {
  active = false;
}

export interface StartCrashReportsDeps {
  /** Empty in builds without a Sentry project, which never load the SDK. */
  dsn: string;
  setting: CrashReportsSetting;
  release: string;
  /** This build's instance name, so each release channel reports to its own environment. */
  environment: string;
  home: string;
  /** Requires `@sentry/electron/main` synchronously outside tests. */
  load: () => { init(options: object): void; captureMessage: CaptureMessage };
  /** Electron's `app`, for processes that die. */
  app: ProcessGoneEvents;
  log: (message: string, detail?: unknown) => void;
}

/**
 * Starts Sentry in main when the build has a DSN and the switch was on at launch. Synchronous and
 * before `app` is ready: the SDK's preload injection waits for `ready`, and a renderer that asks
 * whether reports are active must not ask before init. Returns true when it started; a failure is
 * logged and the app carries on.
 */
export function startCrashReports(deps: StartCrashReportsDeps): boolean {
  if (!deps.dsn || !deps.setting.atLaunch) return false;
  try {
    const sentry = deps.load();
    sentry.init({
      dsn: deps.dsn,
      release: deps.release,
      environment: deps.environment,
      // userInfo false stops the SDK asking Sentry to infer the IP address (sdk.settings.infer_ip),
      // which it adds after beforeSend. In SDK 11 this replaces sendDefaultPii, which nothing reads.
      dataCollection: { userInfo: false, stackFrameVariables: false },
      maxBreadcrumbs: 0,
      // IPCMode.Classic: renderers reach main through the SDK's injected preload. Protocol mode
      // registers a scheme that has to exist before app ready, which an awaited import can miss.
      ipcMode: 1,
      beforeBreadcrumb: (): null => null,
      beforeSend: (event: ScrubbableEvent) => scrubEvent(event, deps.home),
      integrations: (defaults: { name: string }[]) =>
        defaults.filter((integration) => !DROPPED_INTEGRATIONS.includes(integration.name)),
    });
    active = true;
    reportProcessesGone(deps.app, (message, context) => sentry.captureMessage(message, context));
    return true;
  } catch (error) {
    deps.log('crash reports did not start', errorName(error));
    return false;
  }
}
