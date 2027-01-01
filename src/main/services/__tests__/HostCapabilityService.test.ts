import { beforeEach, describe, expect, it } from 'vitest';
import { ASSISTANT_STACK_REQUIREMENTS } from '../../../shared/assistantStackRequirements';
import { formatBytes } from '../../../shared/utils/format';
import {
  acknowledgeHostCapability,
  assessHostCapability,
  daemonInfoFormat,
  engineLabelForRuntime,
  evaluateHostCapability,
  type HostCapabilityProbes,
} from '../capability/HostCapabilityService';
import { getCapabilityStatus } from '../capability/CapabilityStore';
import type { ContainerRuntime } from '../containerRuntime';

function gib(n: number): number {
  return n * 1024 * 1024 * 1024;
}

function createProbes(overrides: Partial<{
  runtimeRunning: boolean;
  composeVersion: string | null;
  totalMemoryBytes: number;
  cpuCores: number;
  freeDiskBytes: number;
  stackAlreadyRunning: boolean;
}> = {}): HostCapabilityProbes {
  const values = {
    runtimeRunning: true,
    composeVersion: '2.38.2',
    totalMemoryBytes: gib(16),
    cpuCores: 8,
    freeDiskBytes: gib(40),
    stackAlreadyRunning: false,
    ...overrides,
  };
  return {
    isRuntimeRunning: async () => values.runtimeRunning,
    getComposeVersion: async () => values.composeVersion,
    getTotalMemoryBytes: () => values.totalMemoryBytes,
    getCpuCoreCount: () => values.cpuCores,
    getFreeDiskBytes: async () => values.freeDiskBytes,
    isAssistantStackRunning: async () => values.stackAlreadyRunning,
  };
}

describe('daemonInfoFormat', () => {
  it('uses ServerVersion for Docker and Version.Version for Podman', () => {
    expect(daemonInfoFormat('docker')).toBe('{{.ServerVersion}}');
    expect(daemonInfoFormat('podman')).toBe('{{.Version.Version}}');
  });
});

describe('evaluateHostCapability', () => {
  it('passes when all probes meet requirements', () => {
    const assessment = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(16),
      cpuCores: 4,
      freeDiskBytes: gib(30),
    });
    expect(assessment.passed).toBe(true);
    expect(assessment.checks.every((c) => c.passed)).toBe(true);
  });

  it('fails runtime when daemon is down', () => {
    const assessment = evaluateHostCapability({
      runtimeRunning: false,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(16),
      cpuCores: 8,
      freeDiskBytes: gib(40),
    });
    expect(assessment.passed).toBe(false);
    expect(assessment.checks.find((c) => c.id === 'runtime')?.passed).toBe(false);
    expect(assessment.checks.find((c) => c.id === 'runtime')?.detail).toMatch(/bundled container engine/i);
  });

  it('fails compose when missing', () => {
    const assessment = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: null,
      totalMemoryBytes: gib(16),
      cpuCores: 8,
      freeDiskBytes: gib(40),
    });
    expect(assessment.passed).toBe(false);
    expect(assessment.checks.find((c) => c.id === 'compose')?.passed).toBe(false);
  });

  describe('Compose floor (G05-13)', () => {
    const evaluate = (composeVersion: string) =>
      evaluateHostCapability({
        runtimeRunning: true,
        composeVersion,
        totalMemoryBytes: gib(16),
        cpuCores: 8,
        freeDiskBytes: gib(40),
      }).checks.find((c) => c.id === 'compose');

    it('is 2.29.1, the first Compose with progress counts in --progress json', () => {
      expect(ASSISTANT_STACK_REQUIREMENTS.minComposeVersion).toBe('2.29.1');
    });

    it('fails below the floor and says what to do', () => {
      const compose = evaluate('2.29.0');
      expect(compose?.passed).toBe(false);
      expect(compose?.required).toBe('≥ v2.29.1');
      expect(compose?.actual).toBe('v2.29.0');
      expect(compose?.detail).toMatch(/older than v2\.29\.1/);
    });

    it.each(['2.29.1', 'v2.38.2', '2.30.0-desktop.1', '3.0.0'])('passes %s', (version) => {
      expect(evaluate(version)?.passed).toBe(true);
    });

    it('fails a 1.x version', () => {
      expect(evaluate('1.29.2')?.passed).toBe(false);
    });
  });

  describe('Docker Engine floor', () => {
    const evaluate = (dockerEngine: string) =>
      evaluateHostCapability({
        runtimeRunning: true,
        composeVersion: '2.38.2',
        totalMemoryBytes: gib(16),
        cpuCores: 8,
        freeDiskBytes: gib(40),
        runtime: {
          kind: 'docker',
          origin: 'system',
          cliPath: 'docker',
          composeArgv: ['compose'],
          env: {},
          apiEndpoint: 'unix:///var/run/docker.sock',
          version: { cli: '27.0.0', compose: '2.38.2', dockerEngine },
        },
      });

    it('fails below 25 and says what to do', () => {
      const assessment = evaluate('24.0.7');
      const check = assessment.checks.find((c) => c.id === 'runtime');
      expect(assessment.passed).toBe(false);
      expect(check).toMatchObject({ passed: false, required: 'Docker Engine ≥ v25.0.0', actual: 'v24.0.7' });
      expect(check?.detail).toMatch(/Update Docker and retry/);
    });

    it('passes 25', () => {
      expect(evaluate('25.0.0').checks.find((c) => c.id === 'runtime')).toMatchObject({ passed: true, actual: 'Running' });
    });
  });

  describe('engine detail line', () => {
    const runtime = (partial: Partial<ContainerRuntime>): ContainerRuntime => ({
      kind: 'docker',
      origin: 'system',
      cliPath: 'docker',
      composeArgv: ['compose'],
      env: {},
      apiEndpoint: 'unix:///var/run/docker.sock',
      version: { cli: '27.0.0', compose: '2.38.2' },
      ...partial,
    });
    const detail = (r: ContainerRuntime) =>
      evaluateHostCapability({
        runtimeRunning: true,
        composeVersion: '2.38.2',
        totalMemoryBytes: gib(16),
        cpuCores: 8,
        freeDiskBytes: gib(40),
        runtime: r,
      }).checks.find((c) => c.id === 'runtime')?.detail;

    it('names each engine with the shared label, system Podman included', () => {
      expect(detail(runtime({}))).toBe(`Using ${engineLabelForRuntime(runtime({}))}.`);
      expect(detail(runtime({ kind: 'podman', origin: 'bundled' }))).toBe(
        'Using Boundary’s bundled Podman.'
      );
      expect(detail(runtime({ kind: 'podman', origin: 'system' }))).toBe('Using Podman.');
    });
  });

  // Windows and Linux report installed memory less what firmware and the kernel reserve, so a
  // 16 GB machine reads a little under 16 GiB. The check compares whole gigabytes, as shown.
  it('passes a 16 GB machine that reports a little under 16 GiB', () => {
    const assessment = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(15.6),
      cpuCores: 8,
      freeDiskBytes: gib(40),
    });
    const memory = assessment.checks.find((c) => c.id === 'memory');
    expect(memory?.passed).toBe(true);
    expect(memory?.actual).toBe('16 GB');
    expect(assessment.passed).toBe(true);
  });

  it('fails memory that rounds below the threshold', () => {
    const assessment = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(15.5) - 1,
      cpuCores: 8,
      freeDiskBytes: gib(40),
    });
    expect(assessment.passed).toBe(false);
    const memory = assessment.checks.find((c) => c.id === 'memory');
    expect(memory?.passed).toBe(false);
    expect(memory?.required).toBe(`≥ ${formatBytes(ASSISTANT_STACK_REQUIREMENTS.minTotalMemoryBytes)}`);
  });

  it('fails cpu and disk independently', () => {
    const lowCpu = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(16),
      cpuCores: 2,
      freeDiskBytes: gib(40),
    });
    expect(lowCpu.checks.find((c) => c.id === 'cpu')?.passed).toBe(false);

    const lowDisk = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(16),
      cpuCores: 8,
      freeDiskBytes: gib(10),
    });
    expect(lowDisk.checks.find((c) => c.id === 'disk')?.passed).toBe(false);
  });

  it('includes Docker/bundled detail when runtime is resolved', () => {
    const docker = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(16),
      cpuCores: 8,
      freeDiskBytes: gib(40),
      runtime: {
        kind: 'docker',
        origin: 'system',
        cliPath: 'docker',
        composeArgv: ['compose'],
        env: {},
        apiEndpoint: 'unix:///var/run/docker.sock',
        version: { cli: '27.0.0', compose: '2.38.2' },
      },
    });
    expect(docker.checks.find((c) => c.id === 'runtime')?.detail).toMatch(/Docker/i);

    const bundled = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(16),
      cpuCores: 8,
      freeDiskBytes: gib(40),
      runtime: {
        kind: 'podman',
        origin: 'bundled',
        cliPath: '/podman',
        composeBinaryPath: '/docker-compose',
        composeArgv: [],
        env: {},
        apiEndpoint: 'unix:///tmp/podman.sock',
        version: { cli: '5.0.0', compose: '2.38.2' },
      },
    });
    expect(bundled.checks.find((c) => c.id === 'runtime')?.detail).toMatch(/bundled/i);
  });

  it('includes lastRuntimeError on failed runtime and compose checks', () => {
    const assessment = evaluateHostCapability({
      runtimeRunning: false,
      composeVersion: null,
      totalMemoryBytes: gib(16),
      cpuCores: 8,
      freeDiskBytes: gib(40),
      lastRuntimeError: 'Bundled Podman assets are missing.',
    });
    expect(assessment.checks.find((c) => c.id === 'runtime')?.detail).toMatch(
      /Bundled Podman assets are missing/
    );
    expect(assessment.checks.find((c) => c.id === 'compose')?.detail).toMatch(
      /Bundled Podman assets are missing/
    );
  });

  it('passes when the assistant stack is already running even if resources are low', () => {
    const assessment = evaluateHostCapability({
      runtimeRunning: true,
      composeVersion: '2.38.2',
      totalMemoryBytes: gib(4),
      cpuCores: 2,
      freeDiskBytes: gib(5),
      stackAlreadyRunning: true,
    });
    expect(assessment.passed).toBe(true);
    expect(assessment.stackAlreadyRunning).toBe(true);
  });
});

describe('detectAssistantStackRunning', () => {
  it('requires boundary-hermes and boundary-hermes-webui containers', async () => {
    const { detectAssistantStackRunning } = await import('../capability/HostCapabilityService');
    expect(
      await detectAssistantStackRunning(async () => ['hermes', 'hermes-webui'])
    ).toBe(false);
    expect(
      await detectAssistantStackRunning(async () => [
        'boundary-hermes',
        'boundary-hermes-webui',
        'boundary-searxng',
      ])
    ).toBe(true);
  });

  it('requires the checkout names in local-stack mode', async () => {
    const { detectAssistantStackRunning } = await import('../capability/HostCapabilityService');
    expect(
      await detectAssistantStackRunning(async () => ['hermes', 'hermes-webui'], true)
    ).toBe(true);
    expect(
      await detectAssistantStackRunning(
        async () => ['boundary-hermes', 'boundary-hermes-webui'],
        true
      )
    ).toBe(false);
  });
});

describe('assessHostCapability + acknowledge', () => {
  beforeEach(() => {
    // Reset capability store via a failing then passing path is awkward;
    // clear by assessing fail then assessing pass without acknowledge.
  });

  it('persists assessment and keeps acknowledge after a later failure', async () => {
    await assessHostCapability(createProbes({ runtimeRunning: true }));
    const ack = acknowledgeHostCapability();
    expect(ack.success).toBe(true);
    expect(getCapabilityStatus().acknowledged).toBe(true);

    await assessHostCapability(createProbes({ runtimeRunning: false }));
    expect(getCapabilityStatus().acknowledged).toBe(true);
    expect(getCapabilityStatus().lastAssessment?.passed).toBe(false);
  });

  it('allows acknowledge without a passing assessment', async () => {
    await assessHostCapability(createProbes({ runtimeRunning: false }));
    const ack = acknowledgeHostCapability();
    expect(ack.success).toBe(true);
    expect(getCapabilityStatus().acknowledged).toBe(true);
  });
});
