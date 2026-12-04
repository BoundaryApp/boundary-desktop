import { describe, expect, it, vi } from 'vitest';
import {
  isAddressPoolsExhausted,
  listUnusedNetworkProjects,
  unusedNetworkProjects,
  withUnusedNetworkProjects,
} from '../addressPools';
import { describeStartupError } from '../../../../shared/startupErrors';
import type { ContainerRuntime } from '../../containerRuntime/types';

// The tail of the failure from a `bun run dev` start on Docker Desktop on 2026-11-25, with a
// stopped second stack holding 11 networks, as the app showed it.
const POOLS_EXHAUSTED = [
  'Compose exited with code 1: Built"}',
  '{"id":"Image boundary-assistant-search-gate:local","status":"Done","text":"Built"}',
  '{"id":"Network boundary-assistant_credentials","status":"Working","text":"Creating"}',
  '{"id":"Network boundary-assistant_default","status":"Working","text":"Creating"}',
  '{"id":"Network boundary-assistant_credentials","status":"Error","text":"failed to create network boundary-assistant_credentials: Error response from daemon: all predefined address pools have been fully subnetted"}',
  '{"id":"Network boundary-assistant_signin","status":"Error","text":"failed to create network boundary-assistant_signin: Error response from daemon: all predefined address pools have been fully subnetted"}',
  '{"error":true,"message":"failed to create network boundary-assistant_credentials: Error response from daemon: all predefined address pools have been fully subnetted"}',
].join('\n');

const docker = { kind: 'docker' } as ContainerRuntime;
const podman = { kind: 'podman' } as ContainerRuntime;

const INSPECT = JSON.stringify([
  { Name: 'boundary-other-assistant_default', Labels: { 'com.docker.compose.project': 'boundary-other-assistant' }, Containers: {} },
  { Name: 'boundary-other-assistant_internal', Labels: { 'com.docker.compose.project': 'boundary-other-assistant' }, Containers: {} },
  { Name: 'other_default', Labels: { 'com.docker.compose.project': 'other' }, Containers: { abc: { Name: 'other-web-1' } } },
  { Name: 'boundary-dev-assistant_default', Labels: { 'com.docker.compose.project': 'boundary-dev-assistant' }, Containers: {} },
  { Name: 'blog_default', Labels: { 'com.docker.compose.project': 'blog' } },
  { Name: 'bridge', Labels: {}, Containers: {} },
]);

describe('isAddressPoolsExhausted', () => {
  it('matches Docker’s and Podman’s errors', () => {
    expect(isAddressPoolsExhausted(new Error(POOLS_EXHAUSTED))).toBe(true);
    expect(isAddressPoolsExhausted('Error: could not find free subnet from subnet pools')).toBe(true);
  });

  it('ignores other network failures', () => {
    expect(isAddressPoolsExhausted(new Error('network 8f4ecf11f50b not found'))).toBe(false);
  });
});

describe('unusedNetworkProjects', () => {
  it('names projects whose networks no running container uses, without the one starting', () => {
    expect(unusedNetworkProjects(INSPECT, 'boundary-dev-assistant')).toEqual(['blog', 'boundary-other-assistant']);
  });

  it('gives nothing for output it can’t read', () => {
    expect(unusedNetworkProjects('not json', 'x')).toEqual([]);
    expect(unusedNetworkProjects('{}', 'x')).toEqual([]);
  });
});

describe('listUnusedNetworkProjects', () => {
  it('lists and inspects only Compose networks, read-only', async () => {
    const run = vi.fn(async (_runtime: ContainerRuntime, args: string[]) =>
      args[1] === 'ls' ? { stdout: 'a1\nb2\n' } : { stdout: INSPECT }
    );
    await expect(listUnusedNetworkProjects(docker, run, 'boundary-dev-assistant')).resolves.toEqual([
      'blog',
      'boundary-other-assistant',
    ]);
    expect(run.mock.calls.map((call) => call[1])).toEqual([
      ['network', 'ls', '-q', '--filter', 'label=com.docker.compose.project'],
      ['network', 'inspect', 'a1', 'b2'],
    ]);
  });

  it('skips Podman and swallows failures', async () => {
    const run = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(listUnusedNetworkProjects(podman, run, 'x')).resolves.toEqual([]);
    expect(run).not.toHaveBeenCalled();
    await expect(listUnusedNetworkProjects(docker, run, 'x')).resolves.toEqual([]);
  });
});

describe('the start-up screen copy', () => {
  it('names the projects when Boundary found some', () => {
    const error = withUnusedNetworkProjects(new Error(POOLS_EXHAUSTED), ['blog', 'boundary-other-assistant']);
    const described = describeStartupError(error.message);
    expect(described.kind).toBe('address-pools');
    expect(described.title).toBe('The container engine has run out of network addresses');
    expect(described.body).toContain('no running container uses: blog, boundary-other-assistant.');
    expect(described.body).toContain('docker compose -p <name> down');
    expect(described.body).toContain('default-address-pools in Docker Desktop’s Settings, Docker Engine');
    expect(described.body).not.toContain('{"error"');
  });

  it('still says what to do when it found none', () => {
    const error = withUnusedNetworkProjects(new Error(POOLS_EXHAUSTED), []);
    expect(error.message).toBe(POOLS_EXHAUSTED);
    const described = describeStartupError(error.message);
    expect(described.kind).toBe('address-pools');
    expect(described.body).toContain('docker compose down in the project’s folder');
  });

  it('gives Podman its own advice', () => {
    const described = describeStartupError('Compose exited with code 125: Error: could not find free subnet from subnet pools');
    expect(described.kind).toBe('address-pools');
    expect(described.body).toContain('podman network prune');
    expect(described.body).not.toContain('Docker Desktop');
  });
});
