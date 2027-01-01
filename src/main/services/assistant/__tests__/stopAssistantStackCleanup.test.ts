import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  __test,
  announceAssistantStackMakingRoom,
  announceAssistantStackStopping,
  stopAssistantStack,
} from '../AssistantStackService';
import { onAssistantStackLifecycle } from '../stackLifecycle';
import type { AssistantStackLifecycleSnapshot } from '../../../../shared/types/assistantStack';
import { createLifecycleSnapshot } from '../../../../shared/assistantStackLifecycle';
import { dockerRuntime } from './stackServiceMocks';

const fakes = await vi.hoisted(async () => (await import('./stackServiceMocks')).createComposeFakes());

const installedAddons = vi.hoisted(() => ({ ids: [] as string[] }));

const { stopFolderContainers } = vi.hoisted(() => ({ stopFolderContainers: vi.fn(async (): Promise<void> => undefined) }));
vi.mock('../coding/folderContainersRuntime', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  stopFolderContainers,
}));

const { isLocalAssistantStackMode } = vi.hoisted(() => ({
  isLocalAssistantStackMode: vi.fn(() => false),
}));

vi.mock('../../containerRuntime', async (importOriginal) =>
  (await import('./stackServiceMocks')).containerRuntimeMock(await importOriginal(), fakes)
);

vi.mock('../resolveAssistantRoot', async () =>
  (await import('./stackServiceMocks')).resolveAssistantRootMock(() => '/tmp/fake-assistant')
);

vi.mock('../assistantPaths', async () => ({
  ...(await import('./stackServiceMocks')).composePathMocks(),
  resolveAssistantDataRoot: () => '/tmp/assistant-data',
  resolveAssistantUserContentRoot: () => '/tmp/assistant-data',
  resolveAssistantProjectRoot: () => '/tmp/fake-assistant',
  resolveAssistantStackHome: () => '/tmp/assistant-stack-home',
  ensureAssistantDataDirs: async (): Promise<void> => undefined,
  ensureAddonMountSources: async (): Promise<void> => undefined,
  ensureAssistantWorkspaceDir: async (): Promise<void> => undefined,
  hermesConfigExists: () => true,
  removeIncompleteHermesProfiles: async (): Promise<void> => undefined,
}));

vi.mock('../provisionSovereignStack', () => ({
  ensureSovereignProjectProvisioned: async () => '/tmp/fake-assistant',
  isHostSetupComplete: () => true,
  markHostSetupComplete: async (): Promise<void> => undefined,
  needsImageBuild: () => false,
  markImagesBuilt: async (): Promise<void> => undefined,
}));

vi.mock('../runSovereignSetup', () => ({
  runSovereignSetup: async (): Promise<void> => undefined,
}));

vi.mock('../applyLlmToProjectEnv', () => ({
  applyLlmConnectionToProjectFiles: async (): Promise<void> => undefined,
  clearLlmKeysFromProjectEnv: async () => false,
}));

vi.mock('../localStackMode', () => ({
  isLocalAssistantStackMode: () => isLocalAssistantStackMode(),
  localStackStopSkippedMessage: () => 'Local mode: leave stack running',
}));

vi.mock('../AssistantStackStore', async () => {
  const actual = await vi.importActual<typeof import('../AssistantStackStore')>(
    '../AssistantStackStore'
  );
  return {
    ...actual,
    getAssistantRootOverride: () => '/tmp/fake-assistant',
    getInstalledAddons: () => installedAddons.ids,
  };
});

const { runCompose, runComposeStreaming, runCli, getContainerRuntime } = fakes;

describe('stopAssistantStack cleanup', () => {
  beforeEach(() => {
    stopFolderContainers.mockClear();
    __test.resetModuleStateForTests();
    installedAddons.ids = [];
    isLocalAssistantStackMode.mockReset();
    isLocalAssistantStackMode.mockReturnValue(false);
    runComposeStreaming.mockReset();
    runCompose.mockReset();
    runCli.mockReset();
    getContainerRuntime.mockReset();

    getContainerRuntime.mockResolvedValue(dockerRuntime({ compose: '2' }));

    runComposeStreaming.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    runCompose.mockResolvedValue({ stdout: '[]', stderr: '' });
    runCli.mockResolvedValue({ stdout: '', stderr: '' });
  });

  it('stops the containers and keeps them, their volumes and their images', async () => {
    __test.resetLifecycle();

    const result = await stopAssistantStack();
    expect(result.success).toBe(true);

    expect(runComposeStreaming).toHaveBeenCalled();
    const args = runComposeStreaming.mock.calls[0][1] as string[];
    expect(args).toContain('stop');
    expect(args).toContain('--progress');
    expect(args).toContain('json');
    expect(args).not.toContain('down');
    expect(args).not.toContain('--volumes');
    expect(args).not.toContain('--rmi');

    // A volume prune would delete the named volumes on Podman.
    expect(runCli).not.toHaveBeenCalled();

    expect(__test.getLifecycleSnapshot().phase).toBe('stopped');
  });

  it('removes the folder containers before the stack stops, and none on a stack that is not its own', async () => {
    __test.resetLifecycle();
    await stopAssistantStack();
    expect(stopFolderContainers).toHaveBeenCalledTimes(1);
    expect(stopFolderContainers.mock.invocationCallOrder[0]).toBeLessThan(
      runComposeStreaming.mock.invocationCallOrder[0]
    );
    isLocalAssistantStackMode.mockReturnValue(true);
    await stopAssistantStack();
    expect(stopFolderContainers).toHaveBeenCalledTimes(1);
  });

  it('stop passes --profile crm when Twenty is installed', async () => {
    installedAddons.ids = ['twenty'];
    __test.resetLifecycle();

    await stopAssistantStack();

    const args = runComposeStreaming.mock.calls[0][1] as string[];
    expect(args).toContain('stop');
    expect(args.join(' ')).toContain('--profile crm');
  });

  it('reports a failed stop at the error stage, keeping the cards as they were', async () => {
    const snapshots: AssistantStackLifecycleSnapshot[] = [];
    onTestFinished(onAssistantStackLifecycle((snapshot) => snapshots.push(snapshot)));
    runComposeStreaming.mockRejectedValue(new Error('Compose timed out'));

    expect(await stopAssistantStack()).toEqual({ success: false, error: 'Compose timed out' });

    const [before, failed] = snapshots.slice(-2);
    expect(before.phase).toBe('stopping');
    expect(failed).toEqual({
      phase: 'error',
      stage: 'error',
      stageStartedAt: expect.any(Number),
      updatedAt: expect.any(Number),
      message: 'Compose timed out',
      error: 'Compose timed out',
      services: before.services,
    });
  });

  it('shows its message on an ordinary stop', async () => {
    const messages: string[] = [];
    onTestFinished(onAssistantStackLifecycle(({ phase, message }) => messages.push(`${phase}: ${message}`)));
    __test.setLifecycleSnapshot(createLifecycleSnapshot('ready', { message: 'Ready' }));
    messages.length = 0;

    await stopAssistantStack();

    expect(messages[0]).toMatch(/^stopping: Stopping .+ assistant stack…$/);
    expect(messages.at(-1)).toBe('stopped: Assistant stack stopped.');
  });

  it('keeps the announced phase and message on a quiet stop, and still moves the cards', async () => {
    announceAssistantStackMakingRoom('Making room for Twenty…');
    const snapshots: AssistantStackLifecycleSnapshot[] = [];
    onTestFinished(onAssistantStackLifecycle((snapshot) => snapshots.push(snapshot)));
    const card = (snapshot: AssistantStackLifecycleSnapshot) =>
      snapshot.services.find((service) => service.containerName === 'boundary-hermes');
    const before = card(__test.getLifecycleSnapshot());
    expect(before).toBeDefined();
    runComposeStreaming.mockImplementation(async (_runtime, _args, options) => {
      options.onStderrLine(JSON.stringify({ id: 'Container boundary-hermes', status: 'Stopping' }));
      return { stdout: '', stderr: '', code: 0 };
    });

    expect(await stopAssistantStack({ quiet: true })).toEqual({ success: true });

    expect(snapshots.length).toBeGreaterThan(0);
    expect(new Set(snapshots.map(({ phase, message }) => `${phase}: ${message}`))).toEqual(
      new Set(['starting: Making room for Twenty…'])
    );
    expect(card(__test.getLifecycleSnapshot())).not.toEqual(before);
  });

  it('skips compose stop in local-stack mode', async () => {
    isLocalAssistantStackMode.mockReturnValue(true);
    __test.resetLifecycle();

    __test.setLifecycleSnapshot(createLifecycleSnapshot('ready'));

    const result = await stopAssistantStack();
    expect(result.success).toBe(true);
    expect(runComposeStreaming).not.toHaveBeenCalled();
    expect(runCli).not.toHaveBeenCalled();
    // No 'stopping'/'stopped' phase: either one shows the quit overlay.
    expect(__test.getLifecycleSnapshot().phase).toBe('ready');
  });

  it('announces nothing on quit in local-stack mode', async () => {
    isLocalAssistantStackMode.mockReturnValue(true);
    __test.setLifecycleSnapshot(createLifecycleSnapshot('ready'));
    announceAssistantStackStopping();
    expect(__test.getLifecycleSnapshot().phase).toBe('ready');
  });

  it('announceAssistantStackStopping sets stopping phase', async () => {
    __test.setLifecycleSnapshot(createLifecycleSnapshot('ready'));
    announceAssistantStackStopping();
    expect(__test.getLifecycleSnapshot().phase).toBe('stopping');
  });
});
