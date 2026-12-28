import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCrashReportsSetting, type CrashReportsSetting } from '../../crashReports/setting';
import { DROPPED_INTEGRATIONS, crashReportsActive, resetCrashReportsForTests, startCrashReports } from '../../crashReports/start';

interface InitOptions {
  dsn: string;
  release: string;
  environment: string;
  dataCollection: { userInfo: boolean; stackFrameVariables: boolean };
  maxBreadcrumbs: number;
  ipcMode: number;
  beforeBreadcrumb: (crumb: unknown) => unknown;
  beforeSend: (event: Record<string, unknown>) => Record<string, unknown> | null;
  integrations: (defaults: { name: string }[]) => { name: string }[];
}

function setting(on: boolean): CrashReportsSetting {
  const store = { value: on as unknown, get: () => store.value, set: (_k: 'crashReports', v: boolean) => (store.value = v) };
  return createCrashReportsSetting({ env: {}, store });
}

function deps(overrides: Partial<Parameters<typeof startCrashReports>[0]> = {}) {
  const init = vi.fn<(options: InitOptions) => void>();
  const captureMessage = vi.fn();
  const app = new EventEmitter();
  const load = vi.fn(() => ({ init: init as unknown as (options: object) => void, captureMessage }));
  const log = vi.fn();
  return {
    init,
    captureMessage,
    app,
    load,
    log,
    args: {
      dsn: 'https://key@example.ingest.sentry.io/1',
      setting: setting(true),
      release: '0.0.2',
      environment: 'boundary-preview',
      home: '/Users/sam',
      app,
      load,
      log,
      ...overrides,
    },
  };
}

describe('startCrashReports', () => {
  beforeEach(() => resetCrashReportsForTests());

  it('does nothing without a DSN', () => {
    const d = deps({ dsn: '' });
    expect(startCrashReports(d.args)).toBe(false);
    expect(d.load).not.toHaveBeenCalled();
    expect(crashReportsActive()).toBe(false);
  });

  it('does nothing when the switch is off at launch', () => {
    const d = deps({ setting: setting(false) });
    expect(startCrashReports(d.args)).toBe(false);
    expect(d.load).not.toHaveBeenCalled();
  });

  it('starts from the launch value even after the switch is turned off', () => {
    const s = setting(true);
    s.set(false);
    const d = deps({ setting: s });
    expect(startCrashReports(d.args)).toBe(true);
  });

  it('passes the private options', () => {
    const d = deps();
    startCrashReports(d.args);
    const options = d.init.mock.calls[0][0];
    expect(options.dsn).toBe('https://key@example.ingest.sentry.io/1');
    expect(options.release).toBe('0.0.2');
    expect(options.environment).toBe('boundary-preview');
    // No inferred IP address (infer_ip) and no local variable values.
    expect(options.dataCollection).toEqual({ userInfo: false, stackFrameVariables: false });
    expect(options.maxBreadcrumbs).toBe(0);
    // Classic IPC: Protocol mode registers a scheme that must exist before app ready.
    expect(options.ipcMode).toBe(1);
    expect(options.beforeBreadcrumb({ message: 'x' })).toBeNull();
    expect(options.beforeSend({ message: 'read /Users/sam/a "secret"' })).toEqual({ message: 'read ~/a […]' });
  });

  it('removes minidumps, local variables, breadcrumbs and sessions from the defaults', () => {
    const d = deps();
    startCrashReports(d.args);
    const options = d.init.mock.calls[0][0];
    const defaults = ['SentryMinidump', 'LocalVariablesAsync', 'Console', 'MainProcessSession', 'ChildProcess', 'LinkedErrors'].map((name) => ({ name }));
    expect(options.integrations(defaults).map((i) => i.name)).toEqual(['LinkedErrors']);
    expect(DROPPED_INTEGRATIONS).toContain('SentryMinidump');
    expect(DROPPED_INTEGRATIONS).toContain('LocalVariablesAsync');
  });

  it('survives an init that throws', () => {
    const d = deps();
    d.init.mockImplementation(() => {
      throw new Error('bad dsn');
    });
    expect(startCrashReports(d.args)).toBe(false);
    expect(d.log).toHaveBeenCalledTimes(1);
    expect(crashReportsActive()).toBe(false);
  });

  it('survives a load that throws', () => {
    const d = deps({
      load: () => {
        throw new Error('missing');
      },
    });
    expect(startCrashReports(d.args)).toBe(false);
    expect(d.log).toHaveBeenCalledTimes(1);
  });

  // Synchronous, so PreloadInjection's app.once('ready') is registered before ready and a
  // renderer asking crash-reports:get already sees active.
  it('has called init by the time it returns', () => {
    const d = deps();
    startCrashReports(d.args);
    expect(d.init).toHaveBeenCalledTimes(1);
    expect(crashReportsActive()).toBe(true);
  });

  it('marks itself active after init', () => {
    const d = deps();
    expect(startCrashReports(d.args)).toBe(true);
    expect(crashReportsActive()).toBe(true);
  });

  it('reports a crashed process once started', () => {
    const d = deps();
    startCrashReports(d.args);
    d.app.emit('render-process-gone', {}, {}, { reason: 'crashed' });
    expect(d.captureMessage).toHaveBeenCalledTimes(1);
  });

  it('listens for no crashes while the switch is off', () => {
    const d = deps({ setting: setting(false) });
    startCrashReports(d.args);
    expect(d.app.eventNames()).toEqual([]);
  });
});
