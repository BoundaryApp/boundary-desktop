import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshStackHostLocation } from '../../../../shared/types/stackHostLocation';
import type { HostKeyCheck, SshConnection, SshTarget } from '../sshConnection';
import { SshStackHostError, type SshStackHost, type SshStackHostDeps } from '../sshStackHost';
import { classifyConnectFailure, connectSshStackLocation, type SshStackSelectionDeps } from '../stackHostSelection';
import { StackLinkError, StackLinkKeyError } from '../link/linkErrors';
import { fakeOpenLink, fakeReverseConnection, sftpOverLocalFiles } from './sshTestDoubles';
import { reverseForwards } from '../sshReverseForwards';
import { portForwards } from '../sshPortForwards';

const PIN = 'v0.3.17';
const FINGERPRINT = 'SHA256:abc';

let stackFolder: string;
let tmp: string;

function fakeConnection(): SshConnection & { close: ReturnType<typeof vi.fn<() => void>> } {
  return {
    exec: vi.fn(),
    sftp: sftpOverLocalFiles(),
    forwardOut: vi.fn(),
    ...fakeReverseConnection(),
    hostKeyFingerprint: FINGERPRINT,
    closed: new Promise(() => {}),
    close: vi.fn<() => void>(),
  };
}

const fakeHost = { kind: 'ssh' } as unknown as SshStackHost;

function setup(overrides: Partial<SshStackSelectionDeps> & { offered?: string } = {}) {
  const connection = fakeConnection();
  const targets: SshTarget[] = [];
  const created: SshStackHostDeps[] = [];
  const deps: SshStackSelectionDeps = {
    // Accepts when the check does, as ssh2 does with hostVerifier.
    connect: async (target: SshTarget, check: HostKeyCheck) => {
      targets.push(target);
      if (!(await check(overrides.offered ?? FINGERPRINT))) throw new Error('Host denied (verification failed)');
      return connection;
    },
    readKeyFile: async (file) => fs.readFileSync(file, 'utf8'),
    agentSocket: () => '/tmp/agent.sock',
    createHost: async (hostDeps) => (created.push(hostDeps), fakeHost),
    openLink: async () => {
      throw new Error('no link expected');
    },
    homeDir: tmp,
    version: PIN,
    ...overrides,
  };
  return { connection, targets, created, deps };
}

const location = (extra: Partial<SshStackHostLocation> = {}): SshStackHostLocation => ({
  kind: 'ssh',
  host: 'pc.example.com',
  user: 'ana',
  key: { kind: 'agent' },
  stackFolder,
  hostKeyFingerprint: FINGERPRINT,
  ...extra,
});

describe('classifyConnectFailure', () => {
  const denied = new Error('Host denied (verification failed)');
  const refused = Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' });

  it.each([
    ['no key confirmed', denied, 'SHA256:other', undefined, { reason: 'host_key_unconfirmed', fingerprint: 'SHA256:other' }],
    ['another key than the confirmed one', denied, 'SHA256:other', FINGERPRINT, { reason: 'host_key_changed', fingerprint: 'SHA256:other' }],
    ['an unconfirmed key over a refused sign-in', refused, 'SHA256:other', undefined, { reason: 'host_key_unconfirmed', fingerprint: 'SHA256:other' }],
    ['a refused sign-in after the confirmed key', refused, FINGERPRINT, FINGERPRINT, { reason: 'auth_failed' }],
    ['a drop after the confirmed key', new Error('read ECONNRESET'), FINGERPRINT, FINGERPRINT, { reason: 'connect_failed' }],
    ['no key offered', new Error('connect ECONNREFUSED'), null, FINGERPRINT, { reason: 'connect_failed' }],
    ['no key offered or confirmed', new Error('connect ECONNREFUSED'), null, undefined, { reason: 'connect_failed' }],
    ['a thrown null', null, null, FINGERPRINT, { reason: 'connect_failed' }],
  ])('%s', (_name, error, offered, hostKeyFingerprint, expected) => {
    expect(classifyConnectFailure(error, offered, { hostKeyFingerprint })).toEqual(expected);
  });
});

describe('connectSshStackLocation', () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-select-'));
    stackFolder = path.join(tmp, 'stack');
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('creates the host for a release at the pin, signing in with the agent', async () => {
    fs.mkdirSync(stackFolder);
    fs.writeFileSync(path.join(stackFolder, '.stack-version'), `${PIN}\n`);
    const { deps, targets, created, connection } = setup();
    expect(await connectSshStackLocation(location({ port: 2222 }), deps)).toEqual({ ok: true, host: fakeHost });
    expect(targets).toEqual([{ host: 'pc.example.com', port: 2222, username: 'ana', agent: '/tmp/agent.sock' }]);
    expect(created).toEqual([{ connection, stackRoot: stackFolder, hostLabel: 'ana@pc.example.com:2222', version: PIN }]);
    expect(connection.close).not.toHaveBeenCalled();
  });

  it('reads a key file, expanding ~/ to this machine’s home folder', async () => {
    fs.mkdirSync(stackFolder);
    fs.writeFileSync(path.join(stackFolder, '.stack-version'), PIN);
    fs.mkdirSync(path.join(tmp, '.ssh'));
    fs.writeFileSync(path.join(tmp, '.ssh', 'id_test'), 'KEY');
    const { deps, targets } = setup();
    const result = await connectSshStackLocation(location({ key: { kind: 'file', path: '~/.ssh/id_test' } }), deps);
    expect(result.ok).toBe(true);
    expect(targets[0]).toMatchObject({ privateKey: 'KEY' });
    expect(targets[0].agent).toBeUndefined();
  });

  it('reports a key it can’t use before connecting', async () => {
    const noAgent = setup({ agentSocket: () => undefined });
    expect(await connectSshStackLocation(location(), noAgent.deps)).toMatchObject({ ok: false, reason: 'key_unavailable' });
    expect(noAgent.targets).toEqual([]);
    const noFile = setup();
    const result = await connectSshStackLocation(location({ key: { kind: 'file', path: '/nope/id' } }), noFile.deps);
    expect(result).toMatchObject({ ok: false, reason: 'key_unavailable' });
    expect(noFile.targets).toEqual([]);
  });

  it('refuses a host key nobody confirmed, and gives the fingerprint to confirm', async () => {
    const { deps, created } = setup();
    const result = await connectSshStackLocation(location({ hostKeyFingerprint: undefined }), deps);
    expect(result).toMatchObject({ ok: false, reason: 'host_key_unconfirmed', fingerprint: FINGERPRINT });
    expect(result.ok === false && result.message).toBe("ana@pc.example.com's host key (SHA256:abc) hasn't been confirmed yet.");
    expect(created).toEqual([]);
  });

  it('refuses a host key other than the confirmed one', async () => {
    const { deps } = setup({ offered: 'SHA256:other' });
    expect(await connectSshStackLocation(location(), deps)).toMatchObject({
      ok: false,
      reason: 'host_key_changed',
      fingerprint: 'SHA256:other',
      message:
        'ana@pc.example.com offered host key SHA256:other, not the confirmed SHA256:abc. It may have been reinstalled, or something is in the way.',
    });
  });

  it('reports a failed connection', async () => {
    const { deps } = setup({
      connect: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    const result = await connectSshStackLocation(location(), deps);
    expect(result).toMatchObject({ ok: false, reason: 'connect_failed' });
    expect(result.ok === false && result.message).toContain('ECONNREFUSED');
  });

  it('hands adopted forwards to the host it creates', async () => {
    fs.mkdirSync(stackFolder, { recursive: true });
    fs.writeFileSync(path.join(stackFolder, '.stack-version'), `${PIN}\n`);
    fs.writeFileSync(path.join(stackFolder, 'docker-compose.yml'), '');
    const { deps, created } = setup();
    const forwards = portForwards(null);
    const reverse = reverseForwards(null);
    await connectSshStackLocation(location(), deps, { forwards, reverse });
    expect(created[0]?.forwards).toBe(forwards);
    expect(created[0]?.reverse).toBe(reverse);
  });

  it('a client-authentication error is auth_failed', async () => {
    const { deps } = setup({
      connect: async () => {
        // ssh2 sets this level when every sign-in method was refused (lib/client.js).
        throw Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' });
      },
    });
    const result = await connectSshStackLocation(location(), deps);
    expect(result).toMatchObject({ ok: false, reason: 'auth_failed' });
    expect(result.ok === false && result.message).toBe(
      "Can't connect to ana@pc.example.com: All configured authentication methods failed"
    );
  });

  it('a socket error stays connect_failed', async () => {
    const { deps } = setup({
      connect: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED'), { level: 'client-socket' });
      },
    });
    expect(await connectSshStackLocation(location(), deps)).toMatchObject({ ok: false, reason: 'connect_failed' });
  });

  it('reports a missing stack as needing an install, without installing or creating a host', async () => {
    const { deps, created, connection } = setup();
    expect(await connectSshStackLocation(location(), deps)).toMatchObject({
      ok: false,
      reason: 'needs_install',
      installed: { kind: 'none' },
    });
    expect(created).toEqual([]);
    expect(connection.close).toHaveBeenCalled();
  });

  it('reports a release at another version as needing an upgrade', async () => {
    fs.mkdirSync(stackFolder);
    fs.writeFileSync(path.join(stackFolder, '.stack-version'), 'v0.3.15\n');
    const { deps, created, connection } = setup();
    expect(await connectSshStackLocation(location(), deps)).toMatchObject({
      ok: false,
      reason: 'needs_upgrade',
      found: 'v0.3.15',
    });
    expect(created).toEqual([]);
    expect(connection.close).toHaveBeenCalled();
  });

  it('refuses a folder that holds something else', async () => {
    fs.mkdirSync(stackFolder);
    fs.writeFileSync(path.join(stackFolder, 'notes.txt'), 'x');
    const { deps, connection } = setup();
    expect(await connectSshStackLocation(location(), deps)).toMatchObject({ ok: false, reason: 'not_a_stack' });
    expect(connection.close).toHaveBeenCalled();
  });

  it('lets the status command decide a git checkout’s version', async () => {
    fs.mkdirSync(path.join(stackFolder, '.git'), { recursive: true });
    const { deps } = setup({
      createHost: async () => {
        throw new SshStackHostError('version_mismatch', 'The agent stack is 0.3.16.', 'v0.3.16');
      },
    });
    const result = await connectSshStackLocation(location(), deps);
    expect(result).toMatchObject({ ok: false, reason: 'needs_upgrade', found: 'v0.3.16', installed: { kind: 'checkout' } });
    expect(result.ok === false && result.message).toContain('git');
  });

  it('passes on the stack host’s own refusal', async () => {
    fs.mkdirSync(stackFolder);
    fs.writeFileSync(path.join(stackFolder, '.stack-version'), PIN);
    const { deps } = setup({
      createHost: async () => {
        throw new SshStackHostError('forwarding_refused', 'pc refuses port forwarding');
      },
    });
    expect(await connectSshStackLocation(location(), deps)).toMatchObject({
      ok: false,
      reason: 'host_failed',
      hostError: 'forwarding_refused',
      message: 'pc refuses port forwarding',
    });
  });

  describe('over a listener link', () => {
    const KEY = 'ab'.repeat(32);
    const viaLocation = (extra: Partial<SshStackHostLocation> = {}) =>
      location({ host: 'home', via: { kind: 'listener', listenerKey: KEY }, ...extra });

    it('opens the SSH connection over the link’s duplex', async () => {
      fs.mkdirSync(stackFolder);
      fs.writeFileSync(path.join(stackFolder, '.stack-version'), `${PIN}\n`);
      const link = fakeOpenLink();
      const { deps, targets } = setup({ openLink: link.openLink });
      expect(await connectSshStackLocation(viaLocation(), deps)).toEqual({ ok: true, host: fakeHost });
      expect(link.keys).toEqual([KEY]);
      expect(targets).toEqual([{ sock: link.links[0], username: 'ana', agent: '/tmp/agent.sock' }]);
    });

    it('reports each link failure reason with its message', async () => {
      const label = 'ana@home';
      const cases = [
        ['listener_not_found', "No listener answers to that key. The listener isn't running on that computer, or the key is wrong. On a Mac it runs only while someone is logged in. Run ~/.local/bin/sovereign-ssh-listener status there."],
        ['listener_unreachable', `Found the listener for ${label}, but couldn't open a direct path to it. If ~/.local/bin/sovereign-ssh-listener status there shows NAT type randomized, connect this computer from another network.`],
        ['listener_refused', `The listener for ${label} didn't let this computer in. Allow this computer there with the command below. If you already have, run ~/.local/bin/sovereign-ssh-listener status there to check that the listener is running.`],
      ] as const;
      for (const [reason, text] of cases) {
        const { deps, targets } = setup({ openLink: fakeOpenLink(new StackLinkError(reason, 'X')).openLink });
        expect(await connectSshStackLocation(viaLocation(), deps)).toEqual({ ok: false, reason, message: text });
        expect(targets).toEqual([]);
      }
    });

    it('reports a key the keychain won’t open as key_unavailable', async () => {
      const { deps } = setup({ openLink: fakeOpenLink(new StackLinkKeyError('No keychain.')).openLink });
      expect(await connectSshStackLocation(viaLocation(), deps)).toEqual({
        ok: false,
        reason: 'key_unavailable',
        message: 'No keychain.',
      });
    });

    it('destroys the link when SSH fails', async () => {
      const link = fakeOpenLink();
      const { deps } = setup({ openLink: link.openLink, offered: 'SHA256:other' });
      const result = await connectSshStackLocation(viaLocation(), deps);
      expect(result).toMatchObject({ ok: false, reason: 'host_key_changed' });
      expect(link.links[0].destroyed).toBe(true);
    });

    it('never opens a link for an address location', async () => {
      fs.mkdirSync(stackFolder);
      fs.writeFileSync(path.join(stackFolder, '.stack-version'), `${PIN}\n`);
      const openLink = vi.fn(async () => {
        throw new Error('no');
      });
      const { deps } = setup({ openLink });
      await connectSshStackLocation(location(), deps);
      expect(openLink).not.toHaveBeenCalled();
    });
  });
});
