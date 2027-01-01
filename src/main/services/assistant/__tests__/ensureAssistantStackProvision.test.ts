import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { recordDebugLog } from '../../../__tests__/recordDebugLog';
import {
  __test,
  ensureAssistantStackAndApplyLlm,
  ensureAssistantStackOnLaunch,
  ensureAssistantStackRunning,
  ensureAssistantStackRunningInBackground,
  getAssistantStackLifecycle,
} from '../AssistantStackService';
import { onAssistantStackLifecycle } from '../stackLifecycle';
import { ContainerRuntimeUnavailableError } from '../../containerRuntime/types';
import { setAddonInstalled } from '../AssistantStackStore';
import {
  enqueueFolderRemount,
  resetFolderRemountQueueForTests,
  resetMountedProjectFoldersForTests,
} from '../hermes/projectMountState';
import { __resetLlmProxyKeeperForTests } from '../llmProxyKeyKeeper';
import { resetStackModeCacheForTests } from '../localStackMode';
import { addCodingGrantRecord, isHermesPending, resetCodingGrantStoreForTests } from '../coding/codingGrantStore';
import { onBeforeStackUp, onHermesReplaced } from '../hermesLifecycle';
import { describeStartupError } from '../../../../shared/startupErrors';
import type { AssistantStackLifecycleSnapshot } from '../../../../shared/types/assistantStack';
import { isStackComingUp, isStackStartRunning } from '../stackStartActivity';

const runComposeStreaming = vi.fn();
const runCompose = vi.fn();
const clearLlmKeysFromProjectEnv = vi.fn();
const runCli = vi.fn();
const getContainerRuntime = vi.fn();
const ensureSovereignProjectProvisioned = vi.fn();
const runSovereignSetup = vi.fn();
const isHostSetupComplete = vi.fn();
const markHostSetupComplete = vi.fn();
const needsImageBuild = vi.fn();
const markImagesBuilt = vi.fn();
const needsHermesBootstrapForce = vi.fn();
const clearHermesBootstrapForce = vi.fn();
const runPendingLocalUpgrade = vi.fn();
const ensureAddonMountSources = vi.fn(async (_root: string) => {});
const httpOk = vi.fn();
const removeIncompleteHermesProfiles = vi.fn();
const writeProjectsOverlay = vi.fn();
const overlay = vi.hoisted(() => ({ changed: false }));
const syncOverlayAndRecreate = vi.hoisted(() => vi.fn());
const n8n = vi.hoisted(() => ({ enabled: false }));
/** The stored LightRAG setting; undefined until something writes it. */
const rag = vi.hoisted(() => ({ setting: undefined as boolean | undefined }));
const ragStore = vi.hoisted(() => ({
  isLightragEnabled: () => rag.setting === true,
  isLightragSettingUnset: () => rag.setting === undefined,
  setLightragEnabled: (enabled: boolean) => {
    rag.setting = enabled;
  },
}));
/** The n8n and LightRAG flags in the stack's `.env`, and the calls that wrote the old switches there. */
const builtin = vi.hoisted(() => ({
  n8n: false,
  lightrag: false,
  moves: [] as Array<{ root: string; stored: Record<string, boolean> }>,
}));

vi.mock('../../addons/builtinAddons', async () => {
  const actual = await vi.importActual<typeof import('../../addons/builtinAddons')>('../../addons/builtinAddons');
  return {
    ...actual,
    builtinAddonAvailable: () => true,
    readBuiltinEnabled: (_root: string, id: 'n8n' | 'lightrag') => builtin[id],
    moveBuiltinSwitchesToEnv: async (_files: unknown, root: string, deps: { stored(): Record<string, boolean> }) => {
      builtin.moves.push({ root, stored: deps.stored() });
      return {};
    },
  };
});

/** Calls that carried Twenty's flags into the stack's `.env`, with the installed state they read. */
const twentyMoves = vi.hoisted(() => [] as Array<{ root: string; installed: boolean }>);

vi.mock('../../addons/addonComposeState', async () => {
  const actual = await vi.importActual<typeof import('../../addons/addonComposeState')>('../../addons/addonComposeState');
  return {
    ...actual,
    moveTwentyFlagsToEnv: async (_files: unknown, root: string, deps: { installed(root: string): boolean }) => {
      twentyMoves.push({ root, installed: deps.installed(root) });
      return {};
    },
  };
});

/** Store answers single tests change; beforeEach puts them back. */
const storeOverrides = vi.hoisted(() => ({
  setupComplete: false,
  /** Stands in for markAssistantStackSetupComplete when set. */
  markSetupComplete: undefined as (() => void) | undefined,
}));
/** What `config --services` lists for Boundary's profiles in these tests. */
const COMPOSE_SERVICES = ['hermes', 'gpt-researcher', 'gptr-mcp', 'n8n-import', 'n8n'];

vi.mock('../../containerRuntime', async () => {
  const actual = await vi.importActual<typeof import('../../containerRuntime')>(
    '../../containerRuntime'
  );
  return {
    ...actual,
    getContainerRuntime: (...args: unknown[]) => getContainerRuntime(...args),
    runCompose: (...args: unknown[]) => runCompose(...args),
    runComposeStreaming: (...args: unknown[]) => runComposeStreaming(...args),
    runCli: (...args: unknown[]) => runCli(...args),
  };
});

vi.mock('../resolveAssistantRoot', () => ({
  tryResolveAssistantRoot: () => ({
    root: '/tmp/boundary-project',
    error: undefined as string | undefined,
  }),
  resolveAssistantRoot: () => '/tmp/boundary-project',
  resolveActiveAssistantRoot: () => '/tmp/boundary-project',
}));

vi.mock('../assistantPaths', () => ({
  resolveBoundaryOverlayPath: () => '/tmp/docker-compose.boundary.yml',
  resolveAssistantDataRoot: () => '/tmp/boundary-project/data',
  resolveAssistantWorkspaceRoot: () => '/tmp/assistant-workspace',
  resolveAssistantUserContentRoot: () => '/tmp/boundary-project/data',
  resolveAssistantProjectRoot: () => '/tmp/boundary-project',
  resolveAssistantStackHome: () => '/tmp/assistant-stack-home',
  ensureOpenCodeConfigFile: async () => '/tmp/opencode.json',
  ensureAssistantDataDirs: async () => {},
  ensureAddonMountSources: (root: string) => ensureAddonMountSources(root),
  ensureAssistantWorkspaceDir: async () => {},
  hermesConfigExists: () => true,
  removeIncompleteHermesProfiles: (...args: unknown[]) => removeIncompleteHermesProfiles(...args),
}));

const caps = vi.hoisted(() => ({ provision: true }));
vi.mock('../../stackHost/capabilities', async () =>
  (await import('../../stackHost/fakeStackHost')).fakeCapabilitiesModule(() => ({
    hostFolders: true,
    hostCallbacks: true,
    provision: caps.provision,
    engineControl: true,
  }))
);

vi.mock('../provisionSovereignStack', () => ({
  ensureSovereignProjectProvisioned: (...args: unknown[]) =>
    ensureSovereignProjectProvisioned(...args),
  isHostSetupComplete: (...args: unknown[]) => isHostSetupComplete(...args),
  markHostSetupComplete: (...args: unknown[]) => markHostSetupComplete(...args),
  needsImageBuild: (...args: unknown[]) => needsImageBuild(...args),
  markImagesBuilt: (...args: unknown[]) => markImagesBuilt(...args),
  needsHermesBootstrapForce: (...args: unknown[]) => needsHermesBootstrapForce(...args),
  clearHermesBootstrapForce: (...args: unknown[]) => clearHermesBootstrapForce(...args),
  pendingStackUpgrade: (): null => null,
  finishStackUpgrade: async (): Promise<void> => undefined,
  writeStackUpgradeResult: (): void => undefined,
}));

vi.mock('../stackUpgradeHooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stackUpgradeHooks')>()),
  runPendingLocalUpgrade: (...args: unknown[]) => runPendingLocalUpgrade(...args),
}));

const pins = vi.hoisted(() => ({
  settle: vi.fn(),
  keep: vi.fn(),
  sync: vi.fn(),
}));
vi.mock('../stackImagePins', () => ({
  settlePendingAddonUpdate: pins.settle,
  pinsToKeep: pins.keep,
  syncStackImagePins: pins.sync,
}));

vi.mock('../hermes/hermesProjectsOverlay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermes/hermesProjectsOverlay')>()),
  hermesProjectsOverlayExists: () => false,
  writeHermesProjectsOverlay: (...args: unknown[]) => writeProjectsOverlay(...args),
  rewriteHermesProjectsOverlay: async (...args: unknown[]) => {
    await writeProjectsOverlay(...args);
    return { changed: overlay.changed };
  },
  ensureProjectMountPoints: () => {},
  removeProjectMountPoint: async () => {},
}));

vi.mock('../hermes/hermesProjects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermes/hermesProjects')>()),
  syncOverlayAndRecreate,
}));

vi.mock('../hermesWorkerKey', () => ({
  ensureHermesWorkerKey: async () => false,
}));

vi.mock('../runSovereignSetup', () => ({
  runSovereignSetup: (...args: unknown[]) => runSovereignSetup(...args),
}));

vi.mock('../applyLlmToProjectEnv', () => ({
  applyLlmConnectionToProjectFiles: async () => {},
  clearLlmKeysFromProjectEnv: (...args: unknown[]) => clearLlmKeysFromProjectEnv(...args),
}));

vi.mock('../AssistantStackStore', async () => {
  const actual = await vi.importActual<typeof import('../AssistantStackStore')>(
    '../AssistantStackStore'
  );
  return {
    ...actual,
    getAssistantRootOverride: (): null => null,
    isAssistantStackSetupComplete: () => storeOverrides.setupComplete,
    markAssistantStackSetupComplete: () =>
      (storeOverrides.markSetupComplete ?? actual.markAssistantStackSetupComplete)(),
    isN8nEnabled: () => n8n.enabled,
    ...ragStore,
  };
});

vi.mock('../../onboarding/OpenAiOnboardingStore', () => ({
  getLlmConnection: (): null => null,
}));
vi.mock('../../inference/appInferenceChoice', () => ({
  getAppSharedModel: (): null => null,
}));

type StreamingOptions = { env?: NodeJS.ProcessEnv; onStdoutLine: (line: string) => void };

/**
 * The stack is down until compose up runs, then healthy. `onCompose` runs first on each
 * streamed compose call, to record or report output.
 */
function stackComesUpOnCompose(onCompose?: (args: string[], options: StreamingOptions) => void): void {
  let up = false;
  runComposeStreaming.mockImplementation(async (_runtime, args, options) => {
    onCompose?.(args as string[], options as StreamingOptions);
    up = true;
    return { stdout: '', stderr: '', code: 0 };
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: up })) as unknown as typeof fetch);
}

/** The one streamed `up` of the start: `up -d` on Boundary's project with JSON progress. */
function upCall(): { args: string[]; env: NodeJS.ProcessEnv } {
  const ups = runComposeStreaming.mock.calls.filter(([, args]) => (args as string[]).includes('up'));
  expect(ups).toHaveLength(1);
  const args = ups[0][1] as string[];
  expect(args.slice(0, 2)).toEqual(['--progress', 'json']);
  expect(args.slice(args.indexOf('up'), args.indexOf('up') + 2)).toEqual(['up', '-d']);
  return { args, env: (ups[0][2] as StreamingOptions).env ?? {} };
}

/** Captured before any test fakes timers, so a test can let real I/O run while time is fake. */
const realSetImmediate = setImmediate;

describe('ensureAssistantStackRunning host setup gating', () => {
  // A test that times out never reaches its own `finally`; without this, its fake timers would
  // leak into the tests after it.
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    __test.resetModuleStateForTests();
    resetStackModeCacheForTests();
    resetMountedProjectFoldersForTests();
    resetFolderRemountQueueForTests();
    __resetLlmProxyKeeperForTests();
    storeOverrides.setupComplete = false;
    storeOverrides.markSetupComplete = undefined;
    vi.stubEnv('BOUNDARY_LOCAL_STACK', undefined);
    vi.stubEnv('BOUNDARY_ASSISTANT_ROOT', undefined);
    removeIncompleteHermesProfiles.mockReset().mockResolvedValue([]);
    runComposeStreaming.mockReset();
    runCompose.mockReset();
    runCli.mockReset();
    getContainerRuntime.mockReset();
    ensureSovereignProjectProvisioned.mockReset();
    runSovereignSetup.mockReset();
    isHostSetupComplete.mockReset();
    markHostSetupComplete.mockReset();
    httpOk.mockReset();
    needsImageBuild.mockReset().mockReturnValue(false);
    markImagesBuilt.mockReset().mockResolvedValue(undefined);
    needsHermesBootstrapForce.mockReset().mockReturnValue(false);
    clearHermesBootstrapForce.mockReset().mockResolvedValue(undefined);
    runPendingLocalUpgrade.mockReset().mockResolvedValue(null);
    pins.settle.mockReset().mockResolvedValue(false);
    pins.keep.mockReset().mockResolvedValue(new Map());
    pins.sync.mockReset().mockResolvedValue(false);
    clearLlmKeysFromProjectEnv.mockReset().mockResolvedValue(false);
    writeProjectsOverlay
      .mockReset()
      .mockReturnValue('/tmp/assistant-stack-home/docker-compose.projects.yml');

    getContainerRuntime.mockResolvedValue({
      kind: 'docker',
      origin: 'system',
      cliPath: 'docker',
      composeArgv: ['compose'],
      env: {
        DOCKER_HOST: 'unix:///var/run/docker.sock',
        PATH: '/usr/bin',
      },
      apiEndpoint: 'unix:///var/run/docker.sock',
      version: { cli: '1', compose: '2' },
    });
    runComposeStreaming.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    n8n.enabled = false;
    rag.setting = false;
    builtin.n8n = false;
    builtin.lightrag = false;
    builtin.moves = [];
    twentyMoves.length = 0;
    runCompose.mockImplementation(async (_runtime: unknown, args: string[]) => ({
      stdout: args.includes('config') ? `${COMPOSE_SERVICES.join('\n')}\n` : '[]',
      stderr: '',
    }));
    runCli.mockResolvedValue({ stdout: '', stderr: '' });
    ensureSovereignProjectProvisioned.mockResolvedValue('/tmp/boundary-project');
    markHostSetupComplete.mockResolvedValue(undefined);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
      })) as unknown as typeof fetch
    );
  });

  it('runs setup.sh on first ensure when host setup incomplete', async () => {
    isHostSetupComplete.mockReturnValue(false);
    __test.resetLifecycle();

    const result = await ensureAssistantStackRunning();
    expect(result.success).toBe(true);
    expect(ensureSovereignProjectProvisioned).toHaveBeenCalled();
    expect(runSovereignSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        projectRoot: '/tmp/boundary-project',
        workspaceRoot: '/tmp/assistant-workspace',
        env: expect.objectContaining({
          DOCKER_HOST: 'unix:///var/run/docker.sock',
        }),
      })
    );
    expect(markHostSetupComplete).toHaveBeenCalled();
  });

  it('puts an interrupted add-on update back before setup.sh, and keeps newer add-on versions in the pin sync', async () => {
    isHostSetupComplete.mockReturnValue(false);
    const kept = new Map([['N8N_IMAGE', 'n8nio/n8n:2.50.16']]);
    pins.keep.mockResolvedValue(kept);
    __test.resetLifecycle();

    expect((await ensureAssistantStackRunning()).success).toBe(true);
    expect(pins.settle).toHaveBeenCalledWith('/tmp/boundary-project', expect.anything(), expect.anything());
    expect(pins.settle.mock.invocationCallOrder[0]).toBeLessThan(runSovereignSetup.mock.invocationCallOrder[0]);
    expect(pins.sync).toHaveBeenCalledWith(expect.anything(), expect.anything(), kept);
    expect(runPendingLocalUpgrade).toHaveBeenCalledWith(expect.objectContaining({ keptPins: new Set(['N8N_IMAGE']) }));
  });

  it('puts an interrupted add-on update back on a start without setup, before up', async () => {
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    __test.resetLifecycle();

    expect((await ensureAssistantStackRunning()).success).toBe(true);
    upCall();
    expect(pins.settle).toHaveBeenCalledTimes(1);
    expect(pins.settle.mock.invocationCallOrder[0]).toBeLessThan(runComposeStreaming.mock.invocationCallOrder[0]);
    expect(pins.sync).not.toHaveBeenCalled();
  });

  it('starts the stack when the interrupted update can’t be put back, and logs it', async () => {
    isHostSetupComplete.mockReturnValue(true);
    pins.settle.mockRejectedValue(new Error('env.sh set N8N_IMAGE: busy'));
    const logged = recordDebugLog();
    stackComesUpOnCompose();
    __test.resetLifecycle();

    expect((await ensureAssistantStackRunning()).success).toBe(true);
    upCall();
    expect(JSON.stringify(logged)).toContain('interrupted add-on update not put back');
  });

  it('creates the add-on folders the core bootstraps mount before up', async () => {
    // Stack v0.3.13's hermes bootstraps bind-mount data/addons/{twenty,actual/instances}, and
    // Podman refuses a missing source.
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    __test.resetLifecycle();

    const result = await ensureAssistantStackRunning();
    expect(result.success).toBe(true);
    expect(ensureAddonMountSources).toHaveBeenCalledWith('/tmp/boundary-project/data');
    upCall();
    const up = runComposeStreaming.mock.invocationCallOrder.find(
      (_order, i) => (runComposeStreaming.mock.calls[i][1] as string[]).includes('up')
    );
    expect(ensureAddonMountSources.mock.invocationCallOrder[0]).toBeLessThan(up ?? 0);
  });

  it('neither provisions nor runs setup.sh on a host without provision, and still starts', async () => {
    caps.provision = false;
    try {
      isHostSetupComplete.mockReturnValue(false);
      __test.resetLifecycle();

      const result = await ensureAssistantStackRunning();
      expect(result.success).toBe(true);
      expect(ensureSovereignProjectProvisioned).not.toHaveBeenCalled();
      expect(runSovereignSetup).not.toHaveBeenCalled();
      expect(markHostSetupComplete).not.toHaveBeenCalled();
    } finally {
      caps.provision = true;
    }
  });

  it('skips setup.sh when host setup already complete', async () => {
    isHostSetupComplete.mockReturnValue(true);
    __test.resetLifecycle();

    const result = await ensureAssistantStackRunning();
    expect(result.success).toBe(true);
    expect(runSovereignSetup).not.toHaveBeenCalled();
    expect(markHostSetupComplete).not.toHaveBeenCalled();
  });

  it('counts as coming up while `up` runs, and not once it is ready', async () => {
    isHostSetupComplete.mockReturnValue(true);
    const during: boolean[] = [];
    stackComesUpOnCompose(() => during.push(isStackComingUp()));
    __test.resetLifecycle();
    expect((await ensureAssistantStackRunning()).success).toBe(true);
    expect(during).toEqual([true]);
    expect(isStackStartRunning()).toBe(false);
  });

  it('notifies start once, after `up` and the health check', async () => {
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    __test.resetLifecycle();
    const replaced = vi.fn(() => expect(runComposeStreaming).toHaveBeenCalled());
    const off = onHermesReplaced(replaced);
    try {
      expect((await ensureAssistantStackRunning()).success).toBe(true);
      expect(replaced.mock.calls).toEqual([['start']]);
    } finally {
      off();
    }
  });

  it('records the coding folders `up` was given, and keeps one granted during the health wait pending', async () => {
    resetCodingGrantStoreForTests();
    onTestFinished(resetCodingGrantStoreForTests);
    const grant = (hostPath: string) =>
      addCodingGrantRecord({ hostPath, projectId: null, origin: 'add', createdByBoundary: false });
    grant('/Users/ada/Code');
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    __test.resetLifecycle();
    onTestFinished(
      onAssistantStackLifecycle(({ stage }) => {
        if (stage === 'health') grant('/Users/ada/Later');
      })
    );

    expect((await ensureAssistantStackRunning()).success).toBe(true);

    expect(isHermesPending('/Users/ada/Code')).toBe(false);
    expect(isHermesPending('/Users/ada/Later')).toBe(true);
  });

  it('runs the before-up listeners before `up`', async () => {
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    __test.resetLifecycle();
    const beforeUp = vi.fn(async () => {
      expect(runComposeStreaming).not.toHaveBeenCalled();
    });
    const off = onBeforeStackUp(beforeUp);
    try {
      expect((await ensureAssistantStackRunning()).success).toBe(true);
      expect(beforeUp).toHaveBeenCalledTimes(1);
      expect(beforeUp.mock.invocationCallOrder[0]).toBeLessThan(runComposeStreaming.mock.invocationCallOrder[0]);
    } finally {
      off();
    }
  });

  it('fails the start with the message of a before-up listener, without running `up`', async () => {
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    __test.resetLifecycle();
    const off = onBeforeStackUp(async () => {
      throw new Error('Bitwarden’s folders couldn’t be created (vault.sh pre-up exited 2).');
    });
    try {
      const result = await ensureAssistantStackRunning();
      expect(result.success).toBe(false);
      expect(result.error).toContain('vault.sh pre-up exited 2');
      expect(runComposeStreaming).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('notifies nothing when the stack was already running', async () => {
    isHostSetupComplete.mockReturnValue(true);
    __test.resetLifecycle();
    const replaced = vi.fn();
    const off = onHermesReplaced(replaced);
    try {
      expect((await ensureAssistantStackRunning()).success).toBe(true);
      expect(runComposeStreaming).not.toHaveBeenCalled();
      expect(replaced).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('notifies nobody when `up` fails', async () => {
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    runComposeStreaming.mockRejectedValue(new Error('up failed'));
    __test.resetLifecycle();
    const replaced = vi.fn();
    const off = onHermesReplaced(replaced);
    try {
      expect((await ensureAssistantStackRunning()).success).toBe(false);
      expect(replaced).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('runs `up` again after an image download drops, and starts', async () => {
    isHostSetupComplete.mockReturnValue(true);
    let ups = 0;
    stackComesUpOnCompose();
    const comesUp = runComposeStreaming.getMockImplementation()!;
    runComposeStreaming.mockImplementation(async (runtime, args, options) => {
      if ((args as string[]).includes('up') && ++ups === 1) {
        return {
          stdout: '',
          stderr:
            '{"error":true,"message":"Error response from daemon: Head \\"https://registry-1.docker.io/v2/searxng/searxng/manifests/x\\": net/http: TLS handshake timeout"}',
          code: 1,
        };
      }
      return comesUp(runtime, args, options);
    });
    __test.resetLifecycle();
    vi.useFakeTimers();
    try {
      let settled = false;
      const started = ensureAssistantStackRunning().finally(() => {
        settled = true;
      });
      // Give real I/O a turn of the event loop before each step: advancing fake time alone only
      // runs microtasks, so on a loaded machine a fixed number of steps could end before the
      // start reached its retry timer, and nothing would fire it afterwards.
      while (!settled) {
        await new Promise<void>((resolve) => realSetImmediate(resolve));
        if (!settled) await vi.advanceTimersToNextTimerAsync();
      }
      expect((await started).success).toBe(true);
      expect(ups).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still starts when a listener rejects', async () => {
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    __test.resetLifecycle();
    const off = onHermesReplaced(() => Promise.reject(new Error('follow failed')));
    try {
      expect((await ensureAssistantStackRunning()).success).toBe(true);
      await Promise.resolve();
    } finally {
      off();
    }
  });

  it('still starts on launch when finished setup has no provider left', async () => {
    isHostSetupComplete.mockReturnValue(true);
    storeOverrides.setupComplete = true;
    __test.resetLifecycle();

    await ensureAssistantStackOnLaunch();
    expect(getAssistantStackLifecycle().phase).toBe('ready');
  });

  it('finishes setup with no model connected, without applying one', async () => {
    isHostSetupComplete.mockReturnValue(true);
    const markComplete = vi.fn();
    storeOverrides.markSetupComplete = markComplete;
    __test.resetLifecycle();

    const result = await ensureAssistantStackAndApplyLlm();
    expect(result.success).toBe(true);
    expect(result.status.ready).toBe(true);
    expect(markComplete).toHaveBeenCalledTimes(1);
  });

  it('logs a failed project remount on a running stack without its text, which can hold paths', async () => {
    isHostSetupComplete.mockReturnValue(true);
    __test.resetLifecycle();
    const lines = recordDebugLog();
    const remountLines = () => lines.filter((line) => line.message.startsWith('project remount'));
    overlay.changed = true;
    try {
      syncOverlayAndRecreate.mockResolvedValueOnce({ success: false, error: 'no such folder: /Users/a/site' });
      expect((await ensureAssistantStackRunning()).success).toBe(true);
      await vi.waitFor(() =>
        expect(remountLines()).toEqual([{ area: 'assistant-stack', message: 'project remount failed', data: {} }])
      );
      syncOverlayAndRecreate.mockRejectedValueOnce(new Error('no such folder: /Users/a/site'));
      __test.resetLifecycle();
      expect((await ensureAssistantStackRunning()).success).toBe(true);
      await vi.waitFor(() => expect(remountLines().at(1)?.data).toEqual({ errorName: 'Error' }));
    } finally {
      overlay.changed = false;
    }
  });

  it('recreates a running proxy once when its key was still in .env', async () => {
    isHostSetupComplete.mockReturnValue(true);
    clearLlmKeysFromProjectEnv.mockResolvedValue(true);
    __test.resetLifecycle();

    const result = await ensureAssistantStackRunning();
    expect(result.success).toBe(true);
    expect(clearLlmKeysFromProjectEnv).toHaveBeenCalledTimes(1);
    const recreate = runCompose.mock.calls.find(([, args]) =>
      (args as string[]).includes('llm-proxy')
    );
    expect(recreate?.[1]).toEqual(expect.arrayContaining(['up', '-d', '--no-deps', 'llm-proxy']));
  });

  it('leaves a running proxy alone when .env had no key', async () => {
    isHostSetupComplete.mockReturnValue(true);
    __test.resetLifecycle();

    await ensureAssistantStackRunning();
    expect(
      runCompose.mock.calls.some(([, args]) => (args as string[]).includes('llm-proxy'))
    ).toBe(false);
  });

  describe('stub gateway profiles', () => {
    it('are cleaned up before up on the managed install', async () => {
      isHostSetupComplete.mockReturnValue(true);
      stackComesUpOnCompose();
      __test.resetLifecycle();

      expect((await ensureAssistantStackRunning()).success).toBe(true);
      expect(removeIncompleteHermesProfiles).toHaveBeenCalledWith('/tmp/boundary-project/data');
    });

    it('are left alone in a local checkout that Boundary starts itself', async () => {
      vi.stubEnv('BOUNDARY_ASSISTANT_ROOT', '/tmp/dev-assistant-checkout');
      isHostSetupComplete.mockReturnValue(true);
      stackComesUpOnCompose();
      __test.resetLifecycle();

      expect((await ensureAssistantStackRunning()).success).toBe(true);
      expect(runComposeStreaming).toHaveBeenCalled();
      expect(removeIncompleteHermesProfiles).not.toHaveBeenCalled();
    });
  });

  describe('start timing', () => {
    /** One `compose up` that reports the bootstraps and Hermes, then a healthy stack. */
    function composeReportsMilestones(): void {
      stackComesUpOnCompose((args, options) => {
        if (!args.includes('up')) return;
        for (const [id, text] of [
          ['Container boundary-assistant-hermes-api-bootstrap-1', 'Started'],
          ['Container boundary-assistant-hermes-api-bootstrap-1', 'Exited'],
          ['Container boundary-assistant-hermes-browser-bootstrap-1', 'Exited'],
          ['Container boundary-hermes', 'Started'],
        ]) {
          options.onStdoutLine(JSON.stringify({ id, text }));
        }
      });
    }

    it('gives the next start of that kind the finished run to go by', async () => {
      isHostSetupComplete.mockReturnValue(true);
      composeReportsMilestones();
      runCli.mockResolvedValue({ stdout: 'abc123\n', stderr: '' });
      __test.resetLifecycle();
      const seen: AssistantStackLifecycleSnapshot[] = [];
      onTestFinished(onAssistantStackLifecycle((snapshot) => seen.push(snapshot)));

      expect((await ensureAssistantStackRunning()).success).toBe(true);
      const during = seen.filter((snapshot) => snapshot.startTiming).at(-1)?.startTiming;
      expect(during).toMatchObject({ kind: 'relaunch', fromHistory: false });
      expect(Object.keys(during?.reached ?? {})).toEqual(
        expect.arrayContaining(['prepared', 'apiBootstrapDone', 'browserBootstrapDone', 'hermesStarted'])
      );
      expect(getAssistantStackLifecycle().startTiming).toBeUndefined();

      seen.length = 0;
      vi.mocked(fetch).mockImplementation(async () => ({ ok: false }) as Response);
      composeReportsMilestones();
      await ensureAssistantStackRunning();
      const next = seen.find((snapshot) => snapshot.startTiming)?.startTiming;
      expect(next).toMatchObject({ kind: 'relaunch', fromHistory: true });
    });

    it('counts a start with no containers as new containers', async () => {
      isHostSetupComplete.mockReturnValue(true);
      composeReportsMilestones();
      runCli.mockResolvedValue({ stdout: '', stderr: '' });
      __test.resetLifecycle();
      const seen: AssistantStackLifecycleSnapshot[] = [];
      onTestFinished(onAssistantStackLifecycle((snapshot) => seen.push(snapshot)));

      await ensureAssistantStackRunning();
      expect(seen.some((snapshot) => snapshot.startTiming?.kind === 'newContainers')).toBe(true);
    });
  });

  describe('after a pin change', () => {
    const OFFLINE =
      'failed to solve: python:3.12-alpine: failed to resolve source metadata for docker.io/library/python:3.12-alpine: failed to do request: Head "https://registry-1.docker.io/v2/library/python/manifests/3.12-alpine": dial tcp: lookup registry-1.docker.io: no such host';
    const streamed = (verb: 'build' | 'up') =>
      runComposeStreaming.mock.calls.map(([, args]) => args as string[]).filter((args) => args.includes(verb));

    /** Compose where each verb exits as given; Hermes answers only after an `up` when `healthy`. */
    function compose(options: { build?: string; up?: string; healthy?: boolean }): void {
      let up = false;
      runComposeStreaming.mockImplementation(async (_runtime, args: string[]) => {
        const failure = args.includes('build') ? options.build : options.up;
        if (failure) return { stdout: '', stderr: failure, code: 1 };
        if (args.includes('up')) up = options.healthy ?? true;
        return { stdout: '', stderr: '', code: 0 };
      });
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: up })) as unknown as typeof fetch);
    }

    /** Runs the start with time faked, so download retries and the health wait take no real time. */
    async function startWithFakeTime(): ReturnType<typeof ensureAssistantStackRunning> {
      isHostSetupComplete.mockReturnValue(true);
      needsImageBuild.mockReturnValue(true);
      __test.resetLifecycle();
      vi.useFakeTimers();
      let settled = false;
      const result = ensureAssistantStackRunning().finally(() => {
        settled = true;
      });
      while (!settled) {
        await vi.advanceTimersByTimeAsync(5_000);
        await new Promise((resolve) => realSetImmediate(resolve));
      }
      return result;
    }

    it('rebuilds the local images once, before `up`', async () => {
      isHostSetupComplete.mockReturnValue(true);
      needsImageBuild.mockReturnValue(true);
      const order: string[] = [];
      stackComesUpOnCompose((args) => void order.push(args.includes('build') ? 'build' : 'up'));
      markImagesBuilt.mockImplementation(async () => void order.push('recorded'));
      __test.resetLifecycle();

      const result = await ensureAssistantStackRunning();
      expect(result.success).toBe(true);
      expect(order).toEqual(['build', 'recorded', 'up']);
      expect(upCall().args).not.toContain('--build');
    });

    it('keeps the finished build when the stack then fails its health check', async () => {
      compose({ healthy: false });

      const result = await startWithFakeTime();
      expect(result.error).toMatch(/did not become healthy/);
      expect(markImagesBuilt).toHaveBeenCalledTimes(1);
      expect(describeStartupError(result.error).kind).toBe('health');
    });

    it('starts on the images it has when the build can’t reach the registry, and still owes the build', async () => {
      compose({ build: OFFLINE });

      const result = await startWithFakeTime();
      expect(result.success).toBe(true);
      expect(streamed('up')).toHaveLength(1);
      expect(streamed('up')[0]).not.toContain('--build');
      expect(markImagesBuilt).not.toHaveBeenCalled();
    });

    it('asks for the internet when an image is missing too, without waiting through the retries again', async () => {
      compose({ build: OFFLINE, up: OFFLINE });

      const result = await startWithFakeTime();
      expect(result.success).toBe(false);
      expect(describeStartupError(result.error).kind).toBe('network');
      expect(streamed('up')).toHaveLength(1);
    });

    it('says the update needs the internet when the older images don’t start', async () => {
      compose({ build: OFFLINE, healthy: false });

      const result = await startWithFakeTime();
      expect(result.error).toMatch(/did not become healthy/);
      expect(describeStartupError(result.error).kind).toBe('unfinished-update');
    });

    it('says the same when they time out with container logs attached', async () => {
      compose({ build: OFFLINE, up: 'Compose timed out.\n\n--- opencode logs, last lines ---\nexit' });

      const result = await startWithFakeTime();
      expect(describeStartupError(result.error).kind).toBe('unfinished-update');
    });

    it('fails the start on a build error that isn’t the network', async () => {
      compose({ build: 'failed to solve: process "/bin/sh -c false" did not complete successfully: exit code: 1' });

      const result = await startWithFakeTime();
      expect(result.success).toBe(false);
      expect(streamed('up')).toHaveLength(0);
      expect(markImagesBuilt).not.toHaveBeenCalled();
    });

    it('runs the upgrade hooks after setup.sh, before setup counts as done', async () => {
      isHostSetupComplete.mockReturnValue(false);
      const order: string[] = [];
      runSovereignSetup.mockImplementation(async () => void order.push('setup.sh'));
      runPendingLocalUpgrade.mockImplementation(async () => void order.push('upgrade.sh'));
      markHostSetupComplete.mockImplementation(async () => void order.push('setup done'));
      stackComesUpOnCompose(() => void order.push('up'));
      __test.resetLifecycle();

      expect((await ensureAssistantStackRunning()).success).toBe(true);
      expect(order).toEqual(['setup.sh', 'upgrade.sh', 'setup done', 'up']);
    });

    it('fails the start when a hook fails, leaving setup to run again', async () => {
      isHostSetupComplete.mockReturnValue(false);
      runPendingLocalUpgrade.mockRejectedValue(new Error('upgrade hook v0.3.18 failed: error: pg_dump of twenty-db failed'));
      stackComesUpOnCompose();
      __test.resetLifecycle();

      const result = await ensureAssistantStackRunning();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/pg_dump of twenty-db failed/);
      expect(markHostSetupComplete).not.toHaveBeenCalled();
      expect(runComposeStreaming.mock.calls.some(([, args]) => (args as string[]).includes('up'))).toBe(false);
    });

    it('runs both Hermes bootstraps in full on the up a hook asked for, then clears the request', async () => {
      isHostSetupComplete.mockReturnValue(true);
      needsImageBuild.mockReturnValue(true);
      needsHermesBootstrapForce.mockReturnValue(true);
      stackComesUpOnCompose();
      __test.resetLifecycle();

      expect((await ensureAssistantStackRunning()).success).toBe(true);
      expect(upCall().env.HERMES_BOOTSTRAP_FORCE).toBe('1');
      expect(clearHermesBootstrapForce).toHaveBeenCalledTimes(1);
    });

    it('starts without building when the images match the tree', async () => {
      isHostSetupComplete.mockReturnValue(true);
      stackComesUpOnCompose();
      __test.resetLifecycle();

      await ensureAssistantStackRunning();
      expect(upCall().args).not.toContain('--build');
      expect(upCall().env.HERMES_BOOTSTRAP_FORCE).toBeUndefined();
      expect(markImagesBuilt).not.toHaveBeenCalled();
    });
  });

  describe('stopped containers on a removed network', () => {
    const STALE =
      '{"error":true,"message":"Error response from daemon: failed to set up container networking: network 8f4ecf11f50ba8608930cc882c4f9ec0c479a917c6335eb9a4c63be0c492d80a not found"}';
    const ups = () =>
      runComposeStreaming.mock.calls
        .map(([, args]) => args as string[])
        .filter((args) => args.includes('up'));

    it('recreates them once and starts', async () => {
      isHostSetupComplete.mockReturnValue(true);
      let up = false;
      runComposeStreaming.mockImplementation(async (_runtime, args: string[]) => {
        if (!args.includes('up')) return { stdout: '', stderr: '', code: 0 };
        if (!args.includes('--force-recreate')) return { stdout: '', stderr: STALE, code: 1 };
        up = true;
        return { stdout: '', stderr: '', code: 0 };
      });
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: up })) as unknown as typeof fetch);
      __test.resetLifecycle();

      expect((await ensureAssistantStackRunning()).success).toBe(true);
      expect(ups()).toHaveLength(2);
      expect(ups()[0]).not.toContain('--force-recreate');
      expect(ups()[1]).toEqual(expect.arrayContaining(['up', '-d', '--force-recreate']));
    });

    it('reports the error when recreating fails too', async () => {
      isHostSetupComplete.mockReturnValue(true);
      runComposeStreaming.mockImplementation(async (_runtime, args: string[]) =>
        args.includes('up') ? { stdout: '', stderr: STALE, code: 1 } : { stdout: '', stderr: '', code: 0 }
      );
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })) as unknown as typeof fetch);
      __test.resetLifecycle();

      const result = await ensureAssistantStackRunning();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/network [0-9a-f]+ not found/);
      expect(ups()).toHaveLength(2);
    });
  });

  describe('n8n', () => {
    const upArgs = () => upCall().args;

    async function start(): Promise<void> {
      isHostSetupComplete.mockReturnValue(true);
      stackComesUpOnCompose();
      __test.resetLifecycle();
      expect((await ensureAssistantStackRunning()).success).toBe(true);
    }

    it('starts the whole profiles without automation, and runs no `config`, while n8n is off', async () => {
      await start();
      const args = upArgs();
      expect(args).not.toContain('automation');
      expect(args[args.length - 1]).toBe('-d');
      expect(runCompose.mock.calls.some(([, a]) => (a as string[]).includes('config'))).toBe(false);
    });

    it('passes the crm profile when Twenty is installed', async () => {
      const root = '/tmp/boundary-project';
      setAddonInstalled(root, 'twenty', true);
      try {
        await start();
        expect(upArgs().join(' ')).toContain('--profile crm');
      } finally {
        setAddonInstalled(root, 'twenty', false);
      }
    });

    it('names no services when the n8n add-on is on, so `up` starts the whole profiles', async () => {
      builtin.n8n = true;
      await start();
      const args = upArgs();
      expect(args[args.length - 1]).toBe('-d');
      expect(runCompose.mock.calls.some(([, a]) => (a as string[]).includes('config'))).toBe(false);
    });

    it('writes the old switches into the stack’s .env before `up`', async () => {
      n8n.enabled = true;
      rag.setting = false;
      await start();
      expect(builtin.moves).toEqual([{ root: '/tmp/boundary-project', stored: { n8n: true, lightrag: false } }]);
    });

    it('leaves the .env alone for a stack Boundary doesn’t own', async () => {
      vi.stubEnv('BOUNDARY_ASSISTANT_ROOT', '/tmp/dev-assistant-checkout');
      isHostSetupComplete.mockReturnValue(true);
      stackComesUpOnCompose();
      __test.resetLifecycle();
      await ensureAssistantStackRunning();
      expect(builtin.moves).toEqual([]);
      expect(twentyMoves).toEqual([]);
    });

    it('leaves n8n off the start-up cards while n8n is off, and keeps the GPT Researcher API', async () => {
      const seen: AssistantStackLifecycleSnapshot[] = [];
      onTestFinished(onAssistantStackLifecycle((snapshot) => seen.push(snapshot)));
      await start();
      const names = seen.flatMap((snapshot) => snapshot.services.map((s) => s.containerName));
      expect(names).toContain('boundary-hermes');
      expect(names).toContain('boundary-gptr-mcp');
      expect(names).not.toContain('boundary-n8n');
      expect(names).toContain('boundary-gpt-researcher');
    });
  });

  describe('LightRAG', () => {
    function removals(): string[][] {
      return runCompose.mock.calls
        .map(([, args]) => args as string[])
        .filter((args) => args.includes('rm'));
    }

    async function start(): Promise<AssistantStackLifecycleSnapshot[]> {
      isHostSetupComplete.mockReturnValue(true);
      stackComesUpOnCompose();
      __test.resetLifecycle();
      const seen: AssistantStackLifecycleSnapshot[] = [];
      onTestFinished(onAssistantStackLifecycle((snapshot) => seen.push(snapshot)));
      expect((await ensureAssistantStackRunning()).success).toBe(true);
      return seen;
    }

    it('removes the rag containers once on the first start with no setting, then records off', async () => {
      rag.setting = undefined;
      await start();
      const [rm, ...more] = removals();
      expect(more).toEqual([]);
      expect(rm.join(' ')).toContain('--profile rag');
      expect(rm.slice(rm.indexOf('rm'))).toEqual(['rm', '-sf', 'lightrag-mcp', 'lightrag', 'neo4j']);
      expect(rag.setting).toBe(false);

      runCompose.mockClear();
      runComposeStreaming.mockClear();
      await start();
      expect(removals()).toEqual([]);
    });

    it('still starts and tries again next time when the removal fails', async () => {
      rag.setting = undefined;
      runCompose.mockImplementation(async (_runtime: unknown, args: string[]) => {
        if (args.includes('rm')) throw new Error('engine went away');
        return { stdout: args.includes('config') ? `${COMPOSE_SERVICES.join('\n')}\n` : '[]', stderr: '' };
      });
      await start();
      expect(rag.setting).toBeUndefined();
    });

    it('starts without the rag profile while the add-on is off, leaving its flag to the .env', async () => {
      const seen = await start();
      const { args, env } = upCall();
      expect(args.join(' ')).not.toContain('--profile rag');
      expect(env.COMPOSE_PROFILES?.split(',')).not.toContain('rag');
      expect(env.LIGHTRAG_MCP_ENABLED).toBeUndefined();
      expect(removals()).toEqual([]);
      const names = seen.flatMap((snapshot) => snapshot.services.map((s) => s.containerName));
      expect(names).not.toContain('boundary-lightrag');
      expect(names).not.toContain('boundary-lightrag-neo4j');
    });

    it('starts the rag profile while the add-on is on', async () => {
      builtin.lightrag = true;
      const seen = await start();
      const { args, env } = upCall();
      expect(args).toEqual(expect.arrayContaining(['--profile', 'rag']));
      expect(env.COMPOSE_PROFILES?.split(',')).toContain('rag');
      expect(env.LIGHTRAG_MCP_ENABLED).toBeUndefined();
      const names = seen.flatMap((snapshot) => snapshot.services.map((s) => s.containerName));
      expect(names).toContain('boundary-lightrag');
      expect(names).toContain('boundary-lightrag-neo4j');
    });
  });

  describe('Twenty', () => {
    it('start passes --profile crm when Twenty is installed', async () => {
      const root = '/tmp/boundary-project';
      setAddonInstalled(root, 'twenty', true);
      isHostSetupComplete.mockReturnValue(true);
      stackComesUpOnCompose();
      __test.resetLifecycle();

      try {
        await ensureAssistantStackRunning();
        const { args, env } = upCall();
        expect(args.join(' ')).toContain('--profile crm');
        // The flags come from the stack's .env, which the move below writes before `up`.
        expect(env.TWENTY_LOCAL_ENABLED).toBeUndefined();
        expect(env.TWENTY_MCP_ENABLED).toBeUndefined();
        expect(env.COMPOSE_PROFILES?.split(',')).toContain('crm');
        expect(twentyMoves).toEqual([{ root, installed: true }]);
      } finally {
        setAddonInstalled(root, 'twenty', false);
      }
    });
  });

  it('writes the projects overlay and runs `up` in the folder remount queue', async () => {
    isHostSetupComplete.mockReturnValue(true);
    const events: string[] = [];
    stackComesUpOnCompose(() => events.push('up'));
    writeProjectsOverlay.mockImplementation(() => {
      events.push('overlay');
      return '/tmp/assistant-stack-home/docker-compose.projects.yml';
    });
    __test.resetLifecycle();

    let releaseRemount: () => void = () => undefined;
    const before = enqueueFolderRemount(async () => {
      await new Promise<void>((resolve) => (releaseRemount = resolve));
      events.push('remount before');
      return { success: true };
    });
    const start = ensureAssistantStackRunning();
    await vi.waitFor(() => expect(ensureSovereignProjectProvisioned).toHaveBeenCalled());
    // Give the ensure a full event-loop turn to run ahead of the queue if it were going to.
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([]);
    const after = enqueueFolderRemount(async () => {
      events.push('remount after');
      return { success: true };
    });
    releaseRemount();
    await Promise.all([start, before, after]);
    expect(events).toEqual(['remount before', 'overlay', 'up', 'remount after']);
  });

  it('marks a container engine that cannot start as an engine failure', async () => {
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    runComposeStreaming.mockRejectedValue(new ContainerRuntimeUnavailableError('The Podman machine did not start.'));
    __test.resetLifecycle();
    const result = await ensureAssistantStackRunning();
    expect(result).toMatchObject({ success: false, error: 'The Podman machine did not start.' });
    expect(getAssistantStackLifecycle()).toMatchObject({ phase: 'error', errorKind: 'engine' });
  });

  it('gives other start failures no error kind', async () => {
    isHostSetupComplete.mockReturnValue(true);
    stackComesUpOnCompose();
    runComposeStreaming.mockRejectedValue(new Error('something else'));
    __test.resetLifecycle();
    await ensureAssistantStackRunning();
    expect(getAssistantStackLifecycle().phase).toBe('error');
    expect(getAssistantStackLifecycle().errorKind).toBeUndefined();
  });

  it('shares one in-flight ensure across concurrent callers', async () => {
    isHostSetupComplete.mockReturnValue(true);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ensureSovereignProjectProvisioned.mockImplementation(async () => {
      await gate;
      return '/tmp/boundary-project';
    });

    __test.resetLifecycle();

    const first = ensureAssistantStackRunning();
    expect(__test.getEnsureRunningPromise()).toBeTruthy();
    ensureAssistantStackRunningInBackground();
    const second = ensureAssistantStackRunning();

    // tryAttachToLiveLocalStack awaits before provision; wait for the shared ensure to enter it.
    await vi.waitFor(() => {
      expect(ensureSovereignProjectProvisioned).toHaveBeenCalledTimes(1);
    });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(__test.getEnsureRunningPromise()).toBeNull();
  });
});
