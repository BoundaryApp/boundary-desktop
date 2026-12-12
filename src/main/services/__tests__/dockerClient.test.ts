import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  generation: 0,
  endpoint: 'unix:///var/run/docker.sock',
  engineControl: true,
  resolve: vi.fn(),
  Docker: vi.fn(),
}));

vi.mock('dockerode', () => ({
  default: h.Docker,
}));
vi.mock('../containerRuntime/resolveContainerRuntime', () => ({
  runtimeGeneration: () => h.generation,
  getContainerRuntime: h.resolve,
}));
vi.mock('../stackHost/capabilities', () => ({ hasStackCapability: () => h.engineControl }));

beforeEach(() => {
  vi.resetModules();
  h.generation = 0;
  h.endpoint = 'unix:///var/run/docker.sock';
  h.engineControl = true;
  h.resolve.mockReset().mockImplementation(async () => ({ apiEndpoint: h.endpoint }));
  h.Docker.mockReset().mockImplementation(function (this: { options: unknown }, options: unknown) {
    this.options = options;
  });
});

describe('dockerClient', () => {
  it('keeps one client until the runtime cache is reset', async () => {
    const { dockerClient } = await import('../containerRuntime/dockerClient');
    const first = await dockerClient();
    expect(await dockerClient()).toBe(first);
    expect(h.resolve).toHaveBeenCalledTimes(1);
    expect(h.Docker).toHaveBeenCalledTimes(1);
  });

  it('builds a new client when a reset resolves another endpoint, and keeps it for the same one', async () => {
    const { dockerClient } = await import('../containerRuntime/dockerClient');
    const docker = await dockerClient();

    h.generation = 1;
    expect(await dockerClient()).toBe(docker);
    expect(h.Docker).toHaveBeenCalledTimes(1);

    h.generation = 2;
    h.endpoint = 'unix:///tmp/podman/boundary-api.sock';
    const podman = await dockerClient();
    expect(podman).not.toBe(docker);
    expect(h.Docker).toHaveBeenLastCalledWith({ socketPath: '/tmp/podman/boundary-api.sock' });
    expect(await dockerClient()).toBe(podman);
  });

  it('does not keep a client built from a resolve that a reset overtook', async () => {
    const { dockerClient } = await import('../containerRuntime/dockerClient');
    h.resolve.mockImplementationOnce(async () => {
      h.generation = 1;
      return { apiEndpoint: h.endpoint };
    });
    await dockerClient();
    await dockerClient();
    expect(h.resolve).toHaveBeenCalledTimes(2);
  });

  it('is null without the engine here, and getDockerClient is null when no runtime resolves', async () => {
    const { dockerClient, getDockerClient } = await import('../containerRuntime/dockerClient');
    h.engineControl = false;
    await expect(dockerClient()).resolves.toBeNull();
    expect(h.resolve).not.toHaveBeenCalled();

    h.engineControl = true;
    h.resolve.mockRejectedValue(new Error('No container runtime available.'));
    await expect(dockerClient()).rejects.toThrow('No container runtime');
    await expect(getDockerClient()).resolves.toBeNull();
  });
});
