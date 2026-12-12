import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LANDLOCK_UNAVAILABLE_MARK } from '../hostRunLandlockBoot';
import { checkLinuxSandbox, linuxSandboxProblem, readProbe, resetLinuxSandboxProbe } from '../hostRunLinuxProbe';

describe('readProbe', () => {
  it('reads the ABI from a clean exit', () => {
    expect(readProbe({ code: 0, stdout: '{"abi": 6}\n', stderr: '' })).toEqual({ status: 'ok', abi: 6 });
  });

  it('takes the reason from the bootstrap’s marked line', () => {
    expect(readProbe({ code: 97, stdout: '', stderr: `${LANDLOCK_UNAVAILABLE_MARK}seccomp filters are not available\n` })).toEqual({
      status: 'unavailable',
      why: 'seccomp filters are not available',
    });
  });

  it('treats any other result as unavailable', () => {
    expect(readProbe({ code: 0, stdout: 'garbage', stderr: '' }).status).toBe('unavailable');
    expect(readProbe({ code: 0, stdout: '{"abi": 0}', stderr: '' }).status).toBe('unavailable');
    expect(readProbe({ code: null, stdout: '', stderr: 'Killed' })).toEqual({ status: 'unavailable', why: 'the sandbox check did not finish' });
  });
});

describe('checkLinuxSandbox', () => {
  beforeEach(() => resetLinuxSandboxProbe());

  it('runs once and reports a problem only after it finishes', async () => {
    let finish: (out: { code: number | null; stdout: string; stderr: string }) => void = () => undefined;
    const run = vi.fn(() => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => (finish = resolve)));
    const onDone = vi.fn();
    checkLinuxSandbox(onDone, { python: () => '/usr/bin/python3', run });
    checkLinuxSandbox(onDone, { python: () => '/usr/bin/python3', run });
    expect(run).toHaveBeenCalledTimes(1);
    expect(linuxSandboxProblem()).toBeNull();
    finish({ code: 97, stdout: '', stderr: `${LANDLOCK_UNAVAILABLE_MARK}no Landlock\n` });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(linuxSandboxProblem()).toBe('no Landlock');
  });

  it('reports a missing python3 without running anything', () => {
    const run = vi.fn();
    const onDone = vi.fn();
    checkLinuxSandbox(onDone, { python: () => null, run });
    expect(run).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(linuxSandboxProblem()).toMatch(/python3 was not found/);
  });

  it('reports nothing when the sandbox is there', async () => {
    const onDone = vi.fn();
    checkLinuxSandbox(onDone, { python: () => '/usr/bin/python3', run: async () => ({ code: 0, stdout: '{"abi": 4}', stderr: '' }) });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(linuxSandboxProblem()).toBeNull();
  });
});
