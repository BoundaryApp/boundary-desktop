import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_STACK_HERMES_BOOT_TIMEOUT_MS, BOUNDARY_ASSISTANT_PROJECT_NAME } from '../../../../shared/assistantStackConstants';

const fakes = await vi.hoisted(async () => (await import('./stackServiceMocks')).createComposeFakes());
const { local, checkout, installed } = vi.hoisted(() => ({
  local: { on: false },
  checkout: { root: '' },
  installed: { ids: [] as string[] },
}));

vi.mock('../../containerRuntime', async (importOriginal) =>
  (await import('./stackServiceMocks')).containerRuntimeMock(await importOriginal(), fakes)
);

vi.mock('../resolveAssistantRoot', async () =>
  (await import('./stackServiceMocks')).resolveAssistantRootMock(() => checkout.root)
);

vi.mock('../assistantPaths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../assistantPaths')>()),
  ...(await import('./stackServiceMocks')).composePathMocks(),
}));

// The projects overlay sits in the userdata folder every test file shares, and other files
// write it while this one runs; the compose file list here is checked without it.
vi.mock('../hermes/hermesProjectsOverlay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermes/hermesProjectsOverlay')>()),
  hermesProjectsOverlayExists: () => false,
}));

vi.mock('../localStackMode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../localStackMode')>()),
  isLocalAssistantStackMode: () => local.on,
  stackMode: () => ({
    kind: local.on ? 'local' : 'managed',
    root: checkout.root,
    source: local.on ? 'BOUNDARY_ASSISTANT_ROOT' : 'managed',
    attachLive: false,
  }),
}));

vi.mock('../AssistantStackStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../AssistantStackStore')>()),
  getInstalledAddons: () => installed.ids,
}));

import { getAssistantStackAccess, reloadHermesForAddons } from '../AssistantStackService';
import { addCodingGrantRecord, isHermesPending, resetCodingGrantStoreForTests } from '../coding/codingGrantStore';
import { onHermesReplaced } from '../hermesLifecycle';
import { setLifecycle } from '../stackLifecycle';
import { trackStackBringUp, trackStackStart } from '../stackStartActivity';
import { createLifecycleSnapshot } from '../../../../shared/assistantStackLifecycle';
import { composeCalls as parseComposeCalls, dockerRuntime } from './stackServiceMocks';

const { runCompose, runComposeStreaming, getContainerRuntime } = fakes;
const composeCalls = () => parseComposeCalls(runCompose);
const runtime = () =>
  dockerRuntime({ env: { PATH: '/usr/local/bin:/usr/bin', DOCKER_HOST: 'unix:///var/run/docker.sock' } });

describe('reloadHermesForAddons', () => {
  beforeEach(() => {
    checkout.root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-addon-reload-'));
    installed.ids = ['twenty'];
    local.on = false;
    runCompose.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    runComposeStreaming.mockReset();
    getContainerRuntime.mockResolvedValue(runtime());
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })) as unknown as typeof fetch);
  });

  afterEach(() => {
    fs.rmSync(checkout.root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  it('runs both bootstraps forced, then recreates hermes, as make hermes-reload does', async () => {
    expect(await reloadHermesForAddons()).toEqual({ success: true });
    expect(composeCalls().map((c) => c.command)).toEqual([
      ['run', '--rm', '-e', 'HERMES_BOOTSTRAP_FORCE=1', 'hermes-api-bootstrap'],
      ['run', '--rm', '--no-deps', '-e', 'HERMES_BOOTSTRAP_FORCE=1', 'hermes-browser-bootstrap'],
      ['up', '-d', '--no-deps', '--force-recreate', 'hermes'],
    ]);
    // The bootstraps read Twenty's flags from the stack's .env, so none are passed.
    for (const { args, env } of composeCalls()) {
      expect(args).toContain('crm');
      expect(env.TWENTY_LOCAL_ENABLED).toBeUndefined();
      expect(env.TWENTY_MCP_ENABLED).toBeUndefined();
    }
  });

  // `up hermes` alone returns once the container starts, so the health wait covers the boot, which
  // took about 280 s on a busy Mac.
  it('waits for a Hermes that takes minutes to answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const startedAt = Date.now();
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: Date.now() >= startedAt + 280_000 })) as unknown as typeof fetch);
      const pending = reloadHermesForAddons();
      // The compose context reads real files first; the clock moves once `up` runs.
      while (!composeCalls().some((call) => call.command[0] === 'up')) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(290_000);
      expect(await pending).toEqual({ success: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes no profiles and no add-on flags in local stack mode, which reads the checkout’s .env', async () => {
    local.on = true;
    expect(await reloadHermesForAddons()).toEqual({ success: true });
    expect(runCompose).toHaveBeenCalledTimes(3);
    for (const { args, env } of composeCalls()) {
      expect(args).not.toContain('--profile');
      expect(env?.TWENTY_LOCAL_ENABLED).toBeUndefined();
      expect(env?.TWENTY_MCP_ENABLED).toBeUndefined();
    }
  });

  it('reports a failed bootstrap without recreating hermes', async () => {
    runCompose.mockRejectedValueOnce(new Error('bootstrap exited 1'));
    expect(await reloadHermesForAddons()).toEqual({ success: false, error: 'bootstrap exited 1' });
    expect(runCompose).toHaveBeenCalledTimes(1);
  });

  // `compose up` runs the same bootstraps, and two at once write the same profile settings.
  it('refuses while the stack is coming up, and runs no compose command', async () => {
    setLifecycle(createLifecycleSnapshot('starting', { message: 'Starting', stage: 'compose' }));
    let finish = (): void => {};
    const start = trackStackBringUp(new Promise<void>((resolve) => (finish = resolve)));
    try {
      expect(await reloadHermesForAddons()).toEqual({
        success: false,
        error: 'The assistant is still starting. Try again once it’s ready.',
      });
      expect(runCompose).not.toHaveBeenCalled();
    } finally {
      finish();
      await start;
      setLifecycle(createLifecycleSnapshot('idle'));
    }
  });

  // An add-on install resumes at the first ready, before the start has applied the model settings.
  it('waits out the rest of a start that has the stack up', async () => {
    let finish = (): void => {};
    const start = trackStackStart(new Promise<void>((resolve) => (finish = resolve)));
    const pending = reloadHermesForAddons();
    await new Promise((resolve) => setImmediate(resolve));
    expect(runCompose).not.toHaveBeenCalled();
    finish();
    await start;
    expect(await pending).toEqual({ success: true });
    expect(runCompose).toHaveBeenCalledTimes(3);
  });
});

describe('reloadHermesForAddons and coding folders', () => {
  beforeEach(() => {
    checkout.root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-addon-reload-'));
    installed.ids = [];
    local.on = false;
    runCompose.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    getContainerRuntime.mockResolvedValue(runtime());
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })) as unknown as typeof fetch);
    resetCodingGrantStoreForTests();
    addCodingGrantRecord({ hostPath: '/Users/ada/Code', projectId: null, origin: 'add', createdByBoundary: false });
  });

  afterEach(() => {
    resetCodingGrantStoreForTests();
    fs.rmSync(checkout.root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  it('clears the pending restart of a coding folder', async () => {
    expect(isHermesPending('/Users/ada/Code')).toBe(true);
    expect(await reloadHermesForAddons()).toEqual({ success: true });
    expect(isHermesPending('/Users/ada/Code')).toBe(false);
  });

  it('records nothing in local stack mode, whose checkout has its own coding roots', async () => {
    local.on = true;
    expect(await reloadHermesForAddons()).toEqual({ success: true });
    expect(isHermesPending('/Users/ada/Code')).toBe(true);
  });
});

describe('reloadHermesForAddons telling add-ons', () => {
  const replaced = vi.fn();
  let off: () => void = () => {};

  beforeEach(() => {
    checkout.root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-addon-reload-'));
    installed.ids = [];
    local.on = false;
    runCompose.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    getContainerRuntime.mockResolvedValue(runtime());
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })) as unknown as typeof fetch);
    replaced.mockReset();
    off = onHermesReplaced(replaced);
  });

  afterEach(() => {
    off();
    fs.rmSync(checkout.root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  it('notifies addon-reload once after hermes is recreated', async () => {
    expect(await reloadHermesForAddons()).toEqual({ success: true });
    expect(replaced.mock.calls).toEqual([['addon-reload']]);
  });

  it('notifies addon-reload as soon as compose recreates hermes, even when the health wait then fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })) as unknown as typeof fetch);
    vi.useFakeTimers();
    try {
      const pending = reloadHermesForAddons();
      // The add-on flags come from the stack's files first, whose reads fake timers don't hold.
      await vi.waitFor(() => expect(replaced.mock.calls).toEqual([['addon-reload']]));
      await vi.advanceTimersByTimeAsync(ASSISTANT_STACK_HERMES_BOOT_TIMEOUT_MS + 10_000);
      expect((await pending).success).toBe(false);
      expect(replaced.mock.calls).toEqual([['addon-reload']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('notifies nobody when the recreate fails', async () => {
    runCompose.mockImplementation(async (_runtime: unknown, args: string[]) => {
      if (args.includes('--force-recreate')) throw new Error('up failed');
      return { stdout: '', stderr: '' };
    });
    expect((await reloadHermesForAddons()).success).toBe(false);
    expect(replaced).not.toHaveBeenCalled();
  });

  it('still succeeds when a listener rejects', async () => {
    off();
    off = onHermesReplaced(() => Promise.reject(new Error('follow failed')));
    expect(await reloadHermesForAddons()).toEqual({ success: true });
    await Promise.resolve();
  });
});

describe('getAssistantStackAccess for add-ons', () => {
  beforeEach(() => {
    checkout.root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-addon-access-'));
    installed.ids = [];
    local.on = false;
    runComposeStreaming.mockReset().mockResolvedValue({ stdout: '', stderr: '', code: 0, timedOut: false });
    getContainerRuntime.mockResolvedValue(runtime());
  });

  afterEach(() => {
    fs.rmSync(checkout.root, { recursive: true, force: true });
  });

  it('streams compose lines with the env given, over Boundary’s own', async () => {
    const onLine = vi.fn();
    await getAssistantStackAccess().composeStreaming(['pull'], { onLine, env: { TWENTY_LOCAL_ENABLED: '1' } });
    const options = runComposeStreaming.mock.calls[0][2] as {
      env: NodeJS.ProcessEnv;
      onStdoutLine: unknown;
      onStderrLine: unknown;
    };
    expect(options.onStdoutLine).toBe(onLine);
    expect(options.onStderrLine).toBe(onLine);
    expect(options.env.TWENTY_LOCAL_ENABLED).toBe('1');
    expect(options.env.TWENTY_MCP_ENABLED).toBeUndefined();
    expect(options.env.BOUNDARY_ASSISTANT_DATA).toBeTruthy();
  });

  it('points a script’s docker compose at Boundary’s project in managed mode', async () => {
    const env = await getAssistantStackAccess().scriptEnv(['crm']);
    expect(env.COMPOSE_PROJECT_NAME).toBe(BOUNDARY_ASSISTANT_PROJECT_NAME);
    expect(env.COMPOSE_FILE?.split(':')).toEqual(['docker-compose.yml', '/tmp/docker-compose.boundary.yml']);
    expect(env.COMPOSE_PROFILES?.split(',')).toContain('crm');
    expect(env.DOCKER_HOST).toBe('unix:///var/run/docker.sock');
    expect(env.PATH?.split(':')).toContain('/usr/local/bin');
  });

  it('runs script compose and the CLI from the stack folder with the script environment', async () => {
    runCompose.mockReset().mockResolvedValue({ stdout: 'compose-out\n', stderr: '' });
    fakes.runCli.mockReset().mockResolvedValue({ stdout: 'cli-out\n', stderr: '' });
    const access = getAssistantStackAccess();
    expect(await access.scriptCompose(['ps', '-q'], { profiles: ['bitwarden'], timeout: 5_000 })).toEqual({ stdout: 'compose-out\n', stderr: '' });
    const [, composeArgs, composeOptions] = runCompose.mock.calls[0] as [unknown, string[], { cwd: string; env: NodeJS.ProcessEnv; timeout: number }];
    expect(composeArgs).toEqual(['ps', '-q']);
    expect(composeOptions.cwd).toBe(checkout.root);
    expect(composeOptions.timeout).toBe(5_000);
    expect(composeOptions.env.COMPOSE_PROJECT_NAME).toBe(BOUNDARY_ASSISTANT_PROJECT_NAME);
    expect(composeOptions.env.COMPOSE_PROFILES?.split(',')).toContain('bitwarden');
    expect(await access.scriptCli(['inspect', 'x'])).toEqual({ stdout: 'cli-out\n', stderr: '' });
    const [, cliArgs, cliOptions] = fakes.runCli.mock.calls[0] as [unknown, string[], { cwd: string; env: NodeJS.ProcessEnv }];
    expect(cliArgs).toEqual(['inspect', 'x']);
    expect(cliOptions.cwd).toBe(checkout.root);
    expect(cliOptions.env.COMPOSE_PROFILES?.split(',')).not.toContain('bitwarden');
  });

  it('adds the profile to the checkout’s own profiles in local mode', async () => {
    local.on = true;
    fs.writeFileSync(path.join(checkout.root, '.env'), 'COMPOSE_PROFILES=core,rag\n', 'utf8');
    const env = await getAssistantStackAccess().scriptEnv(['crm']);
    expect(env.COMPOSE_PROFILES).toBe('core,rag,crm');
    expect(env.COMPOSE_PROJECT_NAME).toBeUndefined();
    expect(env.COMPOSE_FILE).toBeUndefined();
  });
});
