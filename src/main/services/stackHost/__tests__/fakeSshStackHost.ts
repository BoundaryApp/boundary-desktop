import { vi } from 'vitest';
import { SSH_STACK_CAPABILITIES } from '../../../../shared/stackCapabilities';
import type { HostKeyCheck, SshConnection, SshTarget } from '../sshConnection';
import { SshStackHostError, type SshStackHost, type SshStackHostDeps, type StackStatus } from '../sshStackHost';
import type { SshStackSelectionDeps } from '../stackHostSelection';
import { portForwards, type PortForwards } from '../sshPortForwards';
import { reverseForwards } from '../sshReverseForwards';
import { fakeReverseConnection } from './sshTestDoubles';
import { createFakeStackHost, type FakeStackHost, type FakeStackHostOptions } from '../fakeStackHost';

export type FakeSshStackHost = SshStackHost & {
  files: FakeStackHost['files'];
  calls: FakeStackHost['calls'];
  /** Ends the connection as a dropped network would, resolving `dropped` with {@link forwards}. */
  drop(): void;
  /** What `dropped` hands over; pass `{ forwards }` to the next host to check adoption. */
  forwards: PortForwards;
};

/** An SSH host with `FakeStackHost`'s files and commands, and no folder on this computer. */
export function createFakeSshStackHost(options: FakeStackHostOptions = {}, label = 'ana@pc.example.com'): FakeSshStackHost {
  const fake = createFakeStackHost({ ...options, capabilities: SSH_STACK_CAPABILITIES });
  let end!: () => void;
  const closed = new Promise<void>((resolve) => (end = resolve));
  const forwards = portForwards(null);
  let handOver!: (forwards: PortForwards) => void;
  const dropped = new Promise<PortForwards>((resolve) => (handOver = resolve));
  let closing = false;
  const status: StackStatus = { version: 'pin', project: 'assistant', engine: true, engineKind: 'unknown', services: [] };
  return {
    ...fake,
    kind: 'ssh',
    get localPaths(): never {
      throw new SshStackHostError('not_local', `The agent stack is on ${label}, so it has no folder on this computer.`);
    },
    status: () => status,
    refreshEndpoints: async () => status,
    credentials: async () => ({ dashboardPassword: null, dashboardHandoffSecret: null, apiServerKey: null, llmProxyAdminToken: null }),
    close: vi.fn(async () => {
      closing = true;
      end();
    }),
    closed,
    dropped,
    forwards,
    reverse: reverseForwards(null),
    drop: () => {
      end();
      if (!closing) handOver(forwards);
    },
  };
}

/**
 * Selection deps whose connection reaches a stack at the pin (`.stack-version` read over a fake
 * SFTP) and whose `createHost` hands out `hosts` in order. A function in `hosts` is called for
 * its host, so a test can hold an attempt open or fail it. `created` records each createHost call.
 */
export function fakeSelectionDeps(
  hosts: (SshStackHost | (() => Promise<SshStackHost>))[],
  version = 'v0.3.17'
): SshStackSelectionDeps & {
  connects: SshTarget[];
  created: SshStackHostDeps[];
} {
  const connects: SshTarget[] = [];
  const created: SshStackHostDeps[] = [];
  const connection = (): SshConnection => ({
    exec: vi.fn(),
    sftp: {
      readdir: async () => ['.stack-version', 'docker-compose.yml'],
      readFile: async () => Buffer.from(`${version}\n`),
    } as unknown as SshConnection['sftp'],
    forwardOut: vi.fn(),
    ...fakeReverseConnection(),
    hostKeyFingerprint: 'SHA256:abc',
    closed: new Promise(() => {}),
    close: vi.fn(),
  });
  return {
    connects,
    created,
    connect: async (target: SshTarget, check: HostKeyCheck) => {
      connects.push(target);
      if (!(await check('SHA256:abc'))) throw new Error('Host denied');
      return connection();
    },
    readKeyFile: async () => 'KEY',
    agentSocket: () => '/tmp/agent.sock',
    createHost: async (deps) => {
      created.push(deps);
      const next = hosts.shift();
      if (!next) throw new Error('no more fake hosts');
      return typeof next === 'function' ? next() : next;
    },
    openLink: async () => {
      throw new Error('no link expected');
    },
    homeDir: '/home/test',
    version,
  };
}
