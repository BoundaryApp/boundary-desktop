import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { SshStackHostLocation } from '../../../../shared/types/stackHostLocation';
import type { SshStackSelectionDeps } from '../stackHostSelection';
import { connectConfirmed } from '../stackConnect';

const location: SshStackHostLocation = {
  kind: 'ssh',
  host: 'homeserver.local',
  port: 22,
  user: 'sam',
  key: { kind: 'agent' },
  stackFolder: '/home/sam/agent-stack',
  hostKeyFingerprint: 'SHA256:abc',
};

describe('connectConfirmed', () => {
  it('destroys the link when SSH fails for a listener location', async () => {
    const link = new PassThrough();
    const deps = {
      agentSocket: () => '/tmp/agent.sock',
      readKeyFile: async () => 'KEY',
      homeDir: '/home/test',
      openLink: async () => link,
      connect: async () => {
        throw new Error('Host denied');
      },
    } as unknown as SshStackSelectionDeps;
    const via = { ...location, via: { kind: 'listener' as const, listenerKey: 'ab'.repeat(32) } };
    await expect(connectConfirmed(via, deps)).rejects.toThrow('Host denied');
    expect(link.destroyed).toBe(true);
  });

  it('names a refused sign-in, a changed or unconfirmed host key, an unreachable host and a missing key', async () => {
    const base = {
      agentSocket: () => '/tmp/agent.sock',
      readKeyFile: async () => 'KEY',
      homeDir: '/home/test',
      openLink: async (): Promise<PassThrough> => new PassThrough(),
    };
    const refused = {
      ...base,
      connect: async () => {
        throw Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' });
      },
    } as unknown as SshStackSelectionDeps;
    await expect(connectConfirmed(location, refused)).rejects.toMatchObject({ reason: 'auth_failed' });
    const otherKey = {
      ...base,
      connect: async (_target: unknown, check: (fp: string) => boolean | Promise<boolean>) => {
        if (!(await check('SHA256:other'))) throw new Error('Host denied (verification failed)');
      },
    } as unknown as SshStackSelectionDeps;
    // The install job shows ssh2's own message.
    await expect(connectConfirmed(location, otherKey)).rejects.toMatchObject({
      reason: 'host_key_changed',
      message: 'Host denied (verification failed)',
    });
    const unconfirmed: SshStackHostLocation = { ...location, hostKeyFingerprint: undefined };
    await expect(connectConfirmed(unconfirmed, otherKey)).rejects.toMatchObject({ reason: 'host_key_unconfirmed' });
    const unreachable = {
      ...base,
      connect: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    } as unknown as SshStackSelectionDeps;
    await expect(connectConfirmed(location, unreachable)).rejects.toMatchObject({ reason: 'connect_failed' });
    const noAgent = { ...base, agentSocket: (): undefined => undefined } as unknown as SshStackSelectionDeps;
    await expect(connectConfirmed(location, noAgent)).rejects.toMatchObject({ reason: 'key_unavailable' });
  });
});
