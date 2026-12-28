/**
 * The SSH stack host against a real OpenSSH server (remote stack plan, phase 4): a throwaway
 * `sshd` on 127.0.0.1 run as this user, with its own host key, client key and config in a temp
 * folder, and the stack folder in that temp folder too. Runs only with BOUNDARY_SSHD_TEST=1 and
 * an `sshd` and `sftp-server` on this machine (macOS ships both).
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import DHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startStandInListener } from '../../../../../scripts/stack-link-listener.mjs';
import { bridgeStreamToPort } from '../../../../../packages/circles/src/main/stackLinkBridge';
import { LinkConnectError, openListenerStream } from '../../../../../packages/circles/src/main/stackLinkConnect';
import { LINK_CONNECT_TIMEOUT_MS } from '../../../../../packages/circles/src/shared/stackLinkWire';
import { linkFailureReason, StackLinkError } from '../link/linkErrors';
import { portDuplex } from '../link/portDuplex';
import { fakePortPair } from './fakePortPair';
import { projectEnvVia } from '../../assistant/projectEnv';
import { persistDebugLog } from '../../../persistDebugLog';
import { connectSsh, type HostKeyCheck, type SshConnection, type SshTarget } from '../sshConnection';
import {
  closeStackHost,
  connectedSshStackHost,
  onStackLinkChange,
  reconnectStackHostNow,
  selectStackHost,
  type StackLinkState,
} from '../activeStack';
import { type SshStackSelectionDeps, connectSshStackLocation } from '../stackHostSelection';
import { sshStackCommands } from '../sshStackCommands';
import { sftpStackFiles } from '../sshStackFiles';
import { createSshStackHost } from '../sshStackHost';
import { reverseForwards, type ReverseForwards } from '../sshReverseForwards';
import { probeCallbacks, type CallbackProbeHost } from '../callbackProbe';
import { installStackOverSsh, readInstalledStack } from '../sshStackInstall';
import { verifyStackRelease } from '../stackRelease';
import { checkStackLocation, type StackLocationCheckDeps } from '../stackLocationCheck';
import type { SshLocationDraft } from '../../../../shared/types/stackLocation';
import http from 'node:http';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import type { SshStackHostLocation, StackHostLocation } from '../../../../shared/types/stackHostLocation';

const stored = vi.hoisted(() => ({ location: undefined as unknown }));
vi.mock('../../assistant/AssistantStackStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../assistant/AssistantStackStore')>()),
  getStoredStackHostLocation: () => stored.location,
}));

// Still writes the log; the spy lets a test read the host error code, which only the log carries.
vi.mock('../../../persistDebugLog', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../persistDebugLog')>();
  return { ...real, persistDebugLog: vi.fn(real.persistDebugLog) };
});

const SSHD = ['/usr/sbin/sshd', '/usr/bin/sshd'].find((p) => fs.existsSync(p));
const SFTP_SERVER = ['/usr/libexec/sftp-server', '/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server'].find((p) =>
  fs.existsSync(p)
);
const enabled = process.env.BOUNDARY_SSHD_TEST === '1' && !!SSHD && !!SFTP_SERVER;

/**
 * The stack's listener source (`compose/ssh-listener` in its checkout): STACK_LISTENER_SRC, else
 * the sibling `../assistant` beside this repository's main checkout. Null when it isn't there.
 */
const STACK_LISTENER_SRC = (() => {
  const fromEnv = process.env.STACK_LISTENER_SRC;
  let candidate = fromEnv;
  if (!candidate) {
    try {
      const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
      candidate = path.resolve(path.dirname(commonDir), '../assistant/compose/ssh-listener');
    } catch {
      return null;
    }
  }
  return fs.existsSync(path.join(candidate, 'server.mjs')) ? candidate : null;
})();

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Listens on `port` of this computer's loopback once whatever holds it lets go. sshd's session
 * process keeps a dropped connection's forwarded port until it notices the drop, usually a few
 * milliseconds after the client does. Rejects with EADDRINUSE when the port is still held after
 * `deadlineMs`, and at once with any other error.
 */
async function listenOnceFree(port: number, deadlineMs = 10_000): Promise<net.Server> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const server = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
      return server;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() >= deadline) throw error;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The next link state `match` accepts. */
function nextLinkState(match: (state: StackLinkState | null) => boolean): Promise<StackLinkState | null> {
  return new Promise((resolve) => {
    const off = onStackLinkChange((state) => {
      if (!match(state)) return;
      off();
      resolve(state);
    });
  });
}

/** A Hermes stand-in answering GET /health, and a stand-in stack in `folder` publishing its port. */
async function standInStack(folder: string): Promise<{ hermes: http.Server; close: () => Promise<void> }> {
  const hermes = http.createServer((req, res) => res.writeHead(req.url === '/health' ? 200 : 404).end('ok'));
  await new Promise<void>((resolve) => hermes.listen(0, '127.0.0.1', resolve));
  const hostPort = (hermes.address() as net.AddressInfo).port;
  fs.mkdirSync(path.join(folder, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(folder, '.stack-version'), `${SOVEREIGN_AGENT_STACK_VERSION}\n`);
  const status = {
    version: SOVEREIGN_AGENT_STACK_VERSION,
    project: 'sovereign-agent-stack',
    engine: true,
    services: [{ name: 'hermes', state: 'running', ports: [{ host_ip: '127.0.0.1', host: hostPort, container: 8642, protocol: 'tcp' }] }],
  };
  fs.writeFileSync(path.join(folder, 'scripts', 'status.sh'), `echo '${JSON.stringify(status)}'\n`);
  return { hermes, close: () => new Promise((resolve) => hermes.close(() => resolve())) };
}

/** GET /health through a forwarded local port. */
async function healthThrough(localPort: number): Promise<number> {
  return (await fetch(`http://127.0.0.1:${localPort}/health`, { signal: AbortSignal.timeout(10_000) })).status;
}

/** A listener on this computer's loopback that answers each chunk with `tag:chunk`. */
async function echoListener(tag: string): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => socket.write(`${tag}:${chunk.toString()}`));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * Sends `text` to `host:port` and resolves with the first reply. The stack host is this machine
 * here, so a reverse forward's remote port is reached on 127.0.0.1 as a container would reach it.
 */
function askAt(port: number, text: string, host = '127.0.0.1'): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    socket.setTimeout(10_000, () => socket.destroy(new Error('timed out')));
    socket.once('error', reject);
    socket.once('data', (chunk) => {
      resolve(chunk.toString());
      socket.destroy();
    });
    socket.once('close', () => reject(new Error('closed')));
    socket.once('connect', () => socket.write(text));
  });
}

/** This machine's first non-loopback IPv4 address, standing in for what the LAN reaches. */
function lanAddress(): string | null {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list ?? []) if (entry.family === 'IPv4' && !entry.internal) return entry.address;
  }
  return null;
}

/** Reverse forwards whose re-bind waits are skipped; the real waits are covered by unit tests. */
const quickReverse = (conn: SshConnection | null): ReverseForwards =>
  reverseForwards(conn, { connectLocal: (p) => net.connect(p, '127.0.0.1'), sleep: async () => undefined });

/** Exposes an echo listener and checks a connection to the remote port reaches it. */
async function exposeAndAsk(reverse: ReverseForwards, tag: string): Promise<{ local: number; remote: number; close: () => Promise<void> }> {
  const echo = await echoListener(tag);
  const remote = await reverse.expose(echo.port);
  expect(await askAt(remote, 'hi')).toBe(`${tag}:hi`);
  return { local: echo.port, remote, close: echo.close };
}

async function waitForPort(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => (socket.end(), resolve(true)));
      socket.once('error', () => resolve(false));
    });
    if (open) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`sshd didn't listen on ${port}`);
}

/** Starts an sshd on a free port with its config in `dir/<name>_config`, using `dir`'s keys. */
async function startSshd(dir: string, name: string, extra: string[] = []): Promise<{ port: number; sshd: ChildProcess }> {
  const port = await freePort();
  const config = path.join(dir, `${name}_config`);
  fs.writeFileSync(
    config,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${path.join(dir, 'hostkey')}`,
      `PidFile ${path.join(dir, `${name}.pid`)}`,
      `AuthorizedKeysFile ${path.join(dir, 'authorized_keys')}`,
      'StrictModes no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'UsePAM no',
      `Subsystem sftp ${SFTP_SERVER}`,
      ...extra,
      '',
    ].join('\n')
  );
  // -D keeps it in the foreground, so it is this test's child and stops with it.
  const sshd = spawn(SSHD!, ['-D', '-e', '-f', config], { stdio: 'ignore' });
  await waitForPort(port);
  return { port, sshd };
}

describe.skipIf(!enabled)('SSH stack host against a real sshd', () => {
  let dir: string;
  let port: number;
  let sshd: ChildProcess;
  let hostFingerprint: string;
  let connection: SshConnection;
  const stackRoot = () => path.join(dir, 'stack');
  const connectToSshd = (to = port) =>
    connectSsh(
      { host: '127.0.0.1', port: to, username: os.userInfo().username, privateKey: fs.readFileSync(path.join(dir, 'client'), 'utf8') },
      (fingerprint) => fingerprint === hostFingerprint
    );

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-sshd-')));
    for (const name of ['hostkey', 'client']) {
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(dir, name)]);
    }
    fs.copyFileSync(path.join(dir, 'client.pub'), path.join(dir, 'authorized_keys'));
    hostFingerprint = execFileSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', path.join(dir, 'hostkey.pub')], {
      encoding: 'utf8',
    }).split(' ')[1];
    ({ port, sshd } = await startSshd(dir, 'sshd'));

    fs.mkdirSync(path.join(stackRoot(), 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(stackRoot(), '.env'), 'COMPOSE_PROFILES=core,research\nLLM_MODEL=old\n');
    connection = await connectToSshd();
  }, 30_000);

  afterAll(() => {
    connection?.close();
    sshd?.kill('SIGTERM');
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('pins the host key by its SHA-256 fingerprint, as ssh-keygen prints it', async () => {
    expect(connection.hostKeyFingerprint).toBe(hostFingerprint);
    await expect(
      connectSsh(
        { host: '127.0.0.1', port, username: os.userInfo().username, privateKey: fs.readFileSync(path.join(dir, 'client'), 'utf8') },
        () => false
      )
    ).rejects.toThrow();
  });

  it('reads, writes, lists and removes stack files over SFTP', async () => {
    const files = sftpStackFiles(connection.sftp, { stackRoot: stackRoot(), userContentRoot: async () => path.join(dir, 'content') });
    expect(await files.readText('stack', 'missing')).toBeNull();
    await files.writeText('data', 'hermes/profiles/a/.env', 'K=1\n', { mode: 0o600 });
    expect(fs.statSync(path.join(stackRoot(), 'data/hermes/profiles/a/.env')).mode & 0o777).toBe(0o600);
    await files.writeText('data', 'hermes/profiles/a/.env', 'K=2\n');
    expect(await files.readText('data', 'hermes/profiles/a/.env')).toBe('K=2\n');
    expect(fs.statSync(path.join(stackRoot(), 'data/hermes/profiles/a/.env')).mode & 0o777).toBe(0o600);
    expect(await files.list('data', 'hermes/profiles/a')).toEqual(['.env']);
    expect(await files.stat('data', 'hermes')).toEqual({ kind: 'folder', size: 0 });
    expect(await files.realpath('data', 'hermes/profiles')).toBe('hermes/profiles');
    await files.remove('data', 'hermes');
    expect(fs.existsSync(path.join(stackRoot(), 'data/hermes'))).toBe(false);
  });

  it('runs a stack script in the stack folder with its arguments, variables and stdin', async () => {
    fs.writeFileSync(
      path.join(stackRoot(), 'scripts', 'echo.sh'),
      'printf "%s|" "$PWD" "$@" "$STACK_CLIENT" "$COMPOSE_PROFILES"; IFS= read -r l; printf "%s\\n" "$l"; exit 3\n'
    );
    const commands = sshStackCommands({ exec: connection.exec, stackRoot: stackRoot(), envProfiles: async () => 'core,research' });
    const out: string[] = [];
    const code = await commands.runScript('scripts/echo.sh', ["a b'c", '$HOME'], {
      env: { ...(await commands.scriptEnv(['crm'])), STACK_CLIENT: 'boundary' },
      input: '{"k":1}',
      timeoutMs: 10_000,
      timeoutLine: '',
      onStdout: (line) => out.push(line),
      onStderr: () => undefined,
    });
    expect(code).toBe(3);
    expect(out).toEqual([`${stackRoot()}|a b'c|$HOME|boundary|core,research,crm|{"k":1}`]);
  });

  it("puts Docker's macOS folders after the PATH sshd gives a command", async () => {
    fs.writeFileSync(path.join(stackRoot(), 'scripts', 'path.sh'), 'printf "%s\\n" "$PATH"\n');
    const commands = sshStackCommands({ exec: connection.exec, stackRoot: stackRoot(), envProfiles: async () => null });
    const out: string[] = [];
    await commands.runScript('scripts/path.sh', [], { env: {}, timeoutMs: 10_000, timeoutLine: '', onStdout: (l) => out.push(l), onStderr: () => undefined });
    const dirs = out[0].split(':');
    expect(dirs.indexOf('/usr/local/bin', dirs.indexOf('/usr/bin'))).toBeGreaterThan(dirs.indexOf('/usr/bin'));
    expect(dirs).toContain(`${os.homedir()}/.docker/bin`);
  });

  it('stops a script past its time limit', async () => {
    fs.writeFileSync(path.join(stackRoot(), 'scripts', 'sleep.sh'), 'sleep 30\n');
    const commands = sshStackCommands({ exec: connection.exec, stackRoot: stackRoot(), envProfiles: async () => null });
    const started = Date.now();
    const code = await commands.runScript('scripts/sleep.sh', [], {
      env: {},
      timeoutMs: 300,
      timeoutLine: 'too slow',
      onStdout: () => undefined,
      onStderr: () => undefined,
    });
    expect(code).toBe(124);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('changes the project .env through env.sh over SSH when the stack has it', async () => {
    const stackScripts = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || path.resolve(__dirname, '../../../../../../assistant');
    if (!fs.existsSync(path.join(stackScripts, 'scripts', 'env.sh'))) return;
    fs.cpSync(path.join(stackScripts, 'scripts'), path.join(stackRoot(), 'scripts'), { recursive: true });
    const files = sftpStackFiles(connection.sftp, { stackRoot: stackRoot(), userContentRoot: async () => path.join(stackRoot(), 'data') });
    const commands = sshStackCommands({ exec: connection.exec, stackRoot: stackRoot(), envProfiles: async () => null });
    const env = projectEnvVia(commands, files);
    expect(await env.set({ LLM_MODEL: 'new' })).toBe(true);
    expect(fs.readFileSync(path.join(stackRoot(), '.env'), 'utf8')).toContain('LLM_MODEL=new\n');
  });

  it('reads status and credentials through stand-in scripts and forwards a published port', async () => {
    // A service listening on the host's loopback, as the stack publishes on 127.0.0.1.
    const echo = net.createServer((socket) => socket.on('data', (d) => socket.write(`hermes:${d.toString()}`)));
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    const servicePort = (echo.address() as net.AddressInfo).port;
    // The shapes stack_status.py and credentials.sh print (the pinned version).
    const status = {
      version: SOVEREIGN_AGENT_STACK_VERSION,
      images: {},
      project: 'sovereign-agent-stack',
      host: { os: 'darwin', arch: 'arm64' },
      engine: true,
      services: [
        { name: 'hermes', state: 'running', ports: [{ host_ip: '127.0.0.1', host: servicePort, container: 8642, protocol: 'tcp' }] },
      ],
    };
    fs.writeFileSync(path.join(stackRoot(), 'scripts', 'status.sh'), `[ "$1" = --json ] || exit 2\necho '${JSON.stringify(status)}'\n`);
    fs.writeFileSync(
      path.join(stackRoot(), 'scripts', 'credentials.sh'),
      `[ "$1" = --json ] || exit 2\necho '{"HERMES_DASHBOARD_PASSWORD":"pw","HERMES_DASHBOARD_HANDOFF_SECRET":null,"API_SERVER_KEY":"key","LLM_PROXY_ADMIN_TOKEN":"tok"}'\n`
    );
    const host = await createSshStackHost({ connection: await connectToSshd(), stackRoot: stackRoot(), hostLabel: 'sshd-test' });
    try {
      expect(host.status().services[0].name).toBe('hermes');
      const local = host.endpoints.port('gateway');
      expect(local).not.toBe(servicePort);
      const answer = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(local, '127.0.0.1', () => socket.write('ping'));
        socket.once('data', (d) => (socket.end(), resolve(d.toString())));
        socket.once('error', reject);
      });
      expect(answer).toBe('hermes:ping');
      expect(await host.credentials()).toEqual({
        dashboardPassword: 'pw',
        dashboardHandoffSecret: null,
        apiServerKey: 'key',
        llmProxyAdminToken: 'tok',
      });
    } finally {
      await host.close();
      await new Promise((resolve) => echo.close(resolve));
    }
  });

  /** The stand-in install.sh case over `connection`, installing into `dir/<installDir>`. */
  const installThroughStandIn = async (connection: SshConnection, installDir: string) => {
    // Takes install.sh's arguments at v0.3.16 and prints its JSON lines; unpacks the release
    // where a real install would, and records what it was asked to skip and pass to setup.
    const standIn = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'SKIP="" SETUP=""',
      'while [[ $# -gt 0 ]]; do case "$1" in',
      '  --version) V=$2; shift 2 ;; --dir) D=$2; shift 2 ;; --tarball) T=$2; shift 2 ;; --sha256) S=$2; shift 2 ;;',
      '  --skip-volume) SKIP=$2; shift 2 ;; --json) shift ;; --) shift; SETUP="$*"; break ;; *) exit 2 ;;',
      'esac; done',
      'echo \'{"phase":"setup","step":"check","status":"done"}\'',
      'got="$( (sha256sum "$T" 2> /dev/null || shasum -a 256 "$T") | cut -d" " -f1)"',
      'if [[ "$got" != "$S" ]]; then',
      '  echo "{\\"phase\\":\\"error\\",\\"error\\":\\"checksum_mismatch\\",\\"step\\":\\"verify\\",\\"message\\":\\"sha256 $got, expected $S\\",\\"logTail\\":[],\\"rolledBack\\":false,\\"backup\\":null}"',
      '  exit 1',
      'fi',
      'echo \'{"phase":"setup","step":"verify","status":"done"}\'',
      'mkdir -p "$D" && tar -xzf "$T" -C "$D" --strip-components 1',
      'printf "%s|%s\\n" "$SKIP" "$SETUP" > "$D/args.txt"',
      'echo "{\\"phase\\":\\"done\\",\\"version\\":\\"$V\\",\\"previous_version\\":null,\\"fresh\\":true,\\"backup\\":null,\\"needs_user\\":[{\\"id\\":\\"bitwarden-in-page-fill\\",\\"message\\":\\"Sign in again.\\",\\"version\\":\\"$V\\"}],\\"notices\\":[],\\"doctor\\":\\"passed\\"}"',
      '',
    ].join('\n');
    const top = path.join(dir, 'release', 'sovereign-agent-stack-v9.9.9');
    fs.mkdirSync(path.join(top, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(top, '.stack-version'), 'v9.9.9\n');
    fs.writeFileSync(path.join(top, '.stack-files'), 'scripts/install.sh\n');
    fs.writeFileSync(path.join(top, 'scripts', 'install.sh'), standIn);
    const tarPath = path.join(dir, 'release', 'release.tar.gz');
    execFileSync('tar', ['-czf', tarPath, '-C', path.dirname(top), path.basename(top)]);
    const tarball = fs.readFileSync(tarPath);
    const release = verifyStackRelease(tarball, 'v9.9.9', createHash('sha256').update(tarball).digest('hex'));
    const target = path.join(dir, installDir);
    const steps: string[] = [];

    const result = await installStackOverSsh({
      connection,
      stackRoot: target,
      hostLabel: 'sshd-test',
      release,
      leaveOutModels: true,
      setupArgs: ['--db'],
      onStep: (s) => steps.push(s.step),
      pollMs: 100,
    });
    expect(result).toMatchObject({ version: 'v9.9.9', fresh: true, needsUser: [{ id: 'bitwarden-in-page-fill' }] });
    expect(steps).toEqual(['check', 'verify']);
    expect(await readInstalledStack(connection.sftp, target)).toEqual({ kind: 'release', version: 'v9.9.9' });
    expect(fs.readFileSync(path.join(target, 'args.txt'), 'utf8')).toBe('ollama_data|--db\n');

    await expect(
      installStackOverSsh({ connection, stackRoot: target, hostLabel: 'sshd-test', release: { ...release, sha256: '0'.repeat(64) }, pollMs: 100 })
    ).rejects.toMatchObject({ code: 'checksum_mismatch', step: 'verify' });
  };

  it('installs a release through a stand-in install.sh, which checks the uploaded checksum', async () => {
    await installThroughStandIn(connection, 'installed');
  }, 30_000);

  it('refuses a host whose sshd has AllowTcpForwarding no', async () => {
    const other = await startSshd(dir, 'nofwd', ['AllowTcpForwarding no']);
    try {
      const status = { version: SOVEREIGN_AGENT_STACK_VERSION, project: 'p', engine: true, services: [{ name: 'hermes', state: 'running', ports: [{ host_ip: '127.0.0.1', host: other.port, container: 8642, protocol: 'tcp' }] }] };
      fs.writeFileSync(path.join(stackRoot(), 'scripts', 'status.sh'), `echo '${JSON.stringify(status)}'\n`);
      await expect(
        createSshStackHost({ connection: await connectToSshd(other.port), stackRoot: stackRoot(), hostLabel: 'sshd-test' })
      ).rejects.toMatchObject({ code: 'forwarding_refused' });
    } finally {
      other.sshd.kill('SIGTERM');
    }
  });

  it("refuses a stack folder without the stack's status script", async () => {
    fs.rmSync(path.join(stackRoot(), 'scripts', 'status.sh'), { force: true });
    await expect(
      createSshStackHost({ connection: await connectToSshd(), stackRoot: stackRoot(), hostLabel: 'sshd-test' })
    ).rejects.toMatchObject({ code: 'script_missing' });
  });

  it('opens a stored location only at a confirmed host key and the pinned version', async () => {
    const folder = path.join(dir, 'selected-stack');
    const location: SshStackHostLocation = {
      kind: 'ssh',
      host: '127.0.0.1',
      port,
      user: os.userInfo().username,
      key: { kind: 'file', path: path.join(dir, 'client') },
      stackFolder: folder,
    };
    const deps = {
      connect: connectSsh,
      readKeyFile: (file: string) => fs.promises.readFile(file, 'utf8'),
      agentSocket: (): string | undefined => undefined,
      createHost: createSshStackHost,
      openLink: (): Promise<never> => Promise.reject(new Error('no link in this case')),
      homeDir: os.homedir(),
      version: SOVEREIGN_AGENT_STACK_VERSION,
    };
    // Nothing confirmed yet: the fingerprint offered is the one ssh-keygen prints.
    expect(await connectSshStackLocation(location, deps)).toMatchObject({
      ok: false,
      reason: 'host_key_unconfirmed',
      fingerprint: hostFingerprint,
    });
    const confirmed = { ...location, hostKeyFingerprint: hostFingerprint };
    expect(await connectSshStackLocation({ ...location, hostKeyFingerprint: 'SHA256:other' }, deps)).toMatchObject({
      ok: false,
      reason: 'host_key_changed',
    });
    expect(await connectSshStackLocation(confirmed, deps)).toMatchObject({ ok: false, reason: 'needs_install' });
    fs.mkdirSync(path.join(folder, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.stack-version'), 'v0.3.1\n');
    expect(await connectSshStackLocation(confirmed, deps)).toMatchObject({
      ok: false,
      reason: 'needs_upgrade',
      found: 'v0.3.1',
    });
    fs.writeFileSync(path.join(folder, '.stack-version'), `${SOVEREIGN_AGENT_STACK_VERSION}\n`);
    const status = { version: SOVEREIGN_AGENT_STACK_VERSION, project: 'p', engine: true, services: [] as unknown[] };
    fs.writeFileSync(path.join(folder, 'scripts', 'status.sh'), `echo '${JSON.stringify(status)}'\n`);
    const selected = await connectSshStackLocation(confirmed, deps);
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    try {
      expect(selected.host.capabilities).toEqual({ hostFolders: false, hostCallbacks: false, provision: false, engineControl: false });
      expect(await selected.host.files.readText('stack', '.stack-version')).toBe(`${SOVEREIGN_AGENT_STACK_VERSION}\n`);
      expect(() => selected.host.localPaths).toThrow('no folder on this computer');
    } finally {
      await selected.host.close();
    }
  });

  it('a dropped address connection reconnects on the same local port', async () => {
    const folder = path.join(dir, 'reconnect-stack');
    const stack = await standInStack(folder);
    // Each connection over a socket this test holds, so the test can drop it.
    const sockets: net.Socket[] = [];
    const deps: SshStackSelectionDeps = {
      connect: async (target: SshTarget, check: HostKeyCheck) => {
        if ('sock' in target) return connectSsh(target, check);
        const { host, port: to, ...signIn } = target;
        const sock = net.connect(to ?? 22, host);
        await new Promise<void>((resolve, reject) => sock.once('connect', resolve).once('error', reject));
        sockets.push(sock);
        return connectSsh({ ...signIn, sock }, check);
      },
      readKeyFile: (file: string) => fs.promises.readFile(file, 'utf8'),
      agentSocket: (): string | undefined => undefined,
      createHost: createSshStackHost,
      openLink: (): Promise<never> => Promise.reject(new Error('no link in this case')),
      homeDir: os.homedir(),
      version: SOVEREIGN_AGENT_STACK_VERSION,
    };
    stored.location = {
      kind: 'ssh',
      host: '127.0.0.1',
      port,
      user: os.userInfo().username,
      key: { kind: 'file', path: path.join(dir, 'client') },
      stackFolder: folder,
      hostKeyFingerprint: hostFingerprint,
    } satisfies SshStackHostLocation;
    try {
      const selected = await selectStackHost(deps);
      if (selected.kind !== 'ssh') throw new Error(`not selected: ${JSON.stringify(selected)}`);
      const local = selected.host.endpoints.port('gateway');
      expect(await healthThrough(local)).toBe(200);

      const reconnecting = nextLinkState((state) => state?.state === 'reconnecting');
      sockets.at(-1)!.destroy();
      await reconnecting;
      const open = nextLinkState((state) => state?.state === 'open');
      reconnectStackHostNow();
      await open;
      expect(sockets).toHaveLength(2);
      expect(connectedSshStackHost()?.endpoints.port('gateway')).toBe(local);
      expect(await healthThrough(local)).toBe(200);
    } finally {
      await closeStackHost();
      stored.location = undefined;
      await stack.close();
    }
  }, 30_000);

  describe('reverse forwards (phase 6a)', () => {
    it("binds on the host's 127.0.0.1 only and carries connections to a listener on this computer", async () => {
      const conn = await connectToSshd();
      const reverse = reverseForwards(conn);
      const echo = await exposeAndAsk(reverse, 'client');
      try {
        // Host and client are one machine here, so the local port is taken on the "host" and the
        // forward takes another; on a real host the same port is asked for first and usually free.
        expect(echo.remote).not.toBe(echo.local);
        const lan = lanAddress();
        if (lan) await expect(askAt(echo.remote, 'x', lan)).rejects.toThrow();
        await reverse.withdraw(echo.local);
        await expect(askAt(echo.remote, 'x')).rejects.toThrow();
      } finally {
        await reverse.close();
        conn.close();
        await echo.close();
      }
    }, 30_000);

    it('a host with AllowTcpForwarding local refuses reverse forwards and still allows local ones', async () => {
      const other = await startSshd(dir, 'localonly', ['AllowTcpForwarding local']);
      const conn = await connectToSshd(other.port);
      const reverse = reverseForwards(conn);
      const echo = await echoListener('x');
      try {
        await expect(reverse.expose(echo.port)).rejects.toMatchObject({ code: 'remote_forwarding_refused' });
        // A local forward to the sshd's own port still opens.
        (await conn.forwardOut('127.0.0.1', other.port)).destroy();
      } finally {
        await reverse.close();
        conn.close();
        await echo.close();
        other.sshd.kill('SIGTERM');
      }
    }, 30_000);

    /** A connection over a socket the test holds, so it can drop it as a network would. */
    const droppableConnection = async (): Promise<{ conn: SshConnection; drop: () => void }> => {
      const sock = net.connect(port, '127.0.0.1');
      await new Promise<void>((resolve, reject) => sock.once('connect', resolve).once('error', reject));
      const conn = await connectSsh(
        { username: os.userInfo().username, privateKey: fs.readFileSync(path.join(dir, 'client'), 'utf8'), sock },
        (fingerprint) => fingerprint === hostFingerprint
      );
      return { conn, drop: () => sock.destroy() };
    };

    it('a dropped address connection re-binds the same remote port on the next one', async () => {
      const first = await droppableConnection();
      const reverse = reverseForwards(first.conn);
      const echo = await exposeAndAsk(reverse, 'again');
      const second = await droppableConnection();
      try {
        first.drop();
        await first.conn.closed;
        reverse.detach();
        const changes = await reverse.attach(second.conn);
        // Recorded for the plan's Q2: sshd frees the port as soon as a session's TCP closes.
        expect(changes).toEqual([]);
        expect(reverse.remotePort(echo.local)).toBe(echo.remote);
        expect(await askAt(echo.remote, 'back')).toBe('again:back');
      } finally {
        await reverse.close();
        second.conn.close();
        await echo.close();
      }
    }, 40_000);

    it('a remote port another process holds after a drop gives a different port and reports the change', async () => {
      const first = await droppableConnection();
      const reverse = quickReverse(first.conn);
      const echo = await exposeAndAsk(reverse, 'moved');
      const second = await droppableConnection();
      let squatter: net.Server | null = null;
      try {
        first.drop();
        await first.conn.closed;
        reverse.detach();
        // Something else takes the port in the gap, as the host's own LM Studio could.
        squatter = await listenOnceFree(echo.remote);
        expect(squatter.address()).toMatchObject({ address: '127.0.0.1', port: echo.remote });
        const seen: unknown[] = [];
        reverse.onChange((changes) => seen.push(changes));
        const changes = await reverse.attach(second.conn);
        expect(changes).toHaveLength(1);
        expect(changes[0]).toMatchObject({ localPort: echo.local, from: echo.remote });
        expect(changes[0].to).not.toBe(echo.remote);
        expect(seen).toEqual([changes]);
        expect(await askAt(changes[0].to, 'there')).toBe('moved:there');
      } finally {
        squatter?.close();
        await reverse.close();
        second.conn.close();
        await echo.close();
      }
    }, 30_000);
  });

  describe('the callback probe (phase 6b)', () => {
    /**
     * Stand-ins for `docker` run from the stack folder over this sshd, taking the probe's
     * `compose exec -T hermes python3 - PORT NONCE` with the script on stdin. `reach` runs the real
     * script against the host's 127.0.0.1, where the forward is, as a container reaching the
     * host's loopback does; `nowhere` sends it to a closed port, as on Docker Engine on Linux;
     * `stopped` answers as Compose does for a service that isn't running.
     */
    const STAND_INS = {
      reach: 'exec python3 - "$3" "$4" 127.0.0.1',
      nowhere: 'exec python3 - 1 "$4" 127.0.0.1',
      stopped: 'echo \'service "hermes" is not running\' >&2; exit 1',
    };

    /** A host whose `compose` is the stand-in `name`, run by the real stack commands over SSH. */
    const probeHost = (conn: SshConnection, name: keyof typeof STAND_INS): CallbackProbeHost => {
      const script = `scripts/docker-${name}.sh`;
      fs.writeFileSync(
        path.join(stackRoot(), script),
        ['[ "$1 $2 $3 $4" = "compose exec -T hermes" ] || exit 2', 'shift 4', '[ "$1 $2" = "python3 -" ] || exit 2', STAND_INS[name], ''].join('\n')
      );
      const commands = sshStackCommands({ exec: conn.exec, stackRoot: stackRoot(), envProfiles: async () => null });
      return {
        commands: {
          composeStreaming: async (args, options = {}) => {
            const err: string[] = [];
            const code = await commands.runScript(script, ['compose', ...args], {
              env: {},
              input: options.input,
              timeoutMs: options.timeout ?? 20_000,
              timeoutLine: 'timed out',
              onStdout: () => undefined,
              onStderr: (line) => err.push(line),
            });
            return { stdout: '', stderr: err.join('\n'), code, cancelled: false };
          },
        },
        status: () => ({ engineKind: 'docker-engine' }),
      };
    };

    it.each([
      ['reach', { state: 'on' }],
      ['nowhere', { state: 'off', reason: 'containers_cannot_reach', engineKind: 'docker-engine' }],
      ['stopped', { state: 'pending' }],
    ] as const)('through a stand-in docker that %s gives %o and withdraws its forward', async (name, expected) => {
      const conn = await connectToSshd();
      const reverse = reverseForwards(conn);
      const bound: number[] = [];
      const forwardIn = conn.forwardIn.bind(conn);
      conn.forwardIn = async (p) => {
        const got = await forwardIn(p);
        bound.push(got);
        return got;
      };
      try {
        expect(await probeCallbacks(probeHost(conn, name), reverse)).toEqual(expected);
        expect(bound).toHaveLength(1);
        await expect(askAt(bound[0], 'x')).rejects.toThrow();
      } finally {
        await reverse.close();
        conn.close();
      }
    }, 30_000);

    it('reports remote_forwarding_refused from a host with AllowTcpForwarding local', async () => {
      const other = await startSshd(dir, 'probe-localonly', ['AllowTcpForwarding local']);
      const conn = await connectToSshd(other.port);
      const reverse = reverseForwards(conn);
      try {
        expect(await probeCallbacks(probeHost(conn, 'reach'), reverse)).toEqual({ state: 'off', reason: 'remote_forwarding_refused' });
      } finally {
        await reverse.close();
        conn.close();
        other.sshd.kill('SIGTERM');
      }
    }, 30_000);
  });

  describe('the stack location check (phase 5)', () => {
    const folder = () => path.join(dir, 'checked-stack');
    const draft = (): SshLocationDraft => ({
      host: '127.0.0.1',
      port,
      user: os.userInfo().username,
      key: { kind: 'file', path: path.join(dir, 'client') },
      stackFolder: folder(),
    });
    const checkDeps = (stored: StackHostLocation | null = null, healthWaitMs = 2_000): StackLocationCheckDeps => ({
      select: (location) =>
        connectSshStackLocation(location, {
          connect: connectSsh,
          readKeyFile: (file: string) => fs.promises.readFile(file, 'utf8'),
          agentSocket: (): string | undefined => undefined,
          createHost: createSshStackHost,
          openLink: (): Promise<never> => Promise.reject(new Error('no link in this case')),
          homeDir: os.homedir(),
          version: SOVEREIGN_AGENT_STACK_VERSION,
        }),
      stored: () => stored,
      healthOk: async (url) => {
        try {
          return (await fetch(url, { signal: AbortSignal.timeout(1_000) })).ok;
        } catch {
          return false;
        }
      },
      version: SOVEREIGN_AGENT_STACK_VERSION,
      healthWaitMs,
      healthIntervalMs: 200,
    });
    /** A stand-in status.sh publishing Hermes's API port at `hostPort`, as stack_status.py prints it. */
    const writeStack = (hostPort: number, state: string, engine = true) => {
      fs.mkdirSync(path.join(folder(), 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(folder(), '.stack-version'), `${SOVEREIGN_AGENT_STACK_VERSION}\n`);
      const status = {
        version: SOVEREIGN_AGENT_STACK_VERSION,
        project: 'sovereign-agent-stack',
        engine,
        services: [{ name: 'hermes', state, ports: [{ host_ip: '127.0.0.1', host: hostPort, container: 8643, protocol: 'tcp' }] }],
      };
      fs.writeFileSync(path.join(folder(), 'scripts', 'status.sh'), `echo '${JSON.stringify(status)}'\n`);
    };

    it('goes from an unconfirmed host key to ready against a running stand-in stack', async () => {
      const hermes = http.createServer((req, res) => res.writeHead(req.url === '/health' ? 200 : 404).end());
      await new Promise<void>((resolve) => hermes.listen(0, '127.0.0.1', resolve));
      try {
        writeStack((hermes.address() as net.AddressInfo).port, 'running');
        const first = await checkStackLocation(draft(), undefined, checkDeps());
        expect(first).toMatchObject({ kind: 'host_key_unconfirmed', fingerprint: hostFingerprint });
        const confirmed = await checkStackLocation(draft(), hostFingerprint, checkDeps());
        expect(confirmed).toMatchObject({ kind: 'ready', location: { hostKeyFingerprint: hostFingerprint, stackFolder: folder() } });
      } finally {
        await new Promise((resolve) => hermes.close(resolve));
      }
    });

    it('reports a stopped stack as not answering, and a stopped engine as engine_down', async () => {
      // Nothing listens on the port a stopped service's compose config still names.
      const closedPort = await freePort();
      writeStack(closedPort, 'exited');
      expect(await checkStackLocation(draft(), hostFingerprint, checkDeps(null, 600))).toMatchObject({
        kind: 'not_answering',
      });
      // What v0.3.17's status.sh prints with the engine down (CR 0037 R7).
      writeStack(closedPort, 'unknown', false);
      vi.mocked(persistDebugLog).mockClear();
      expect(await checkStackLocation(draft(), hostFingerprint, checkDeps(null, 600))).toMatchObject({
        kind: 'failed',
        reason: 'host_failed',
      });
      // The code goes to the debug log, not into the check the page gets.
      expect(persistDebugLog).toHaveBeenCalledWith('stack-location', 'check', expect.objectContaining({ hostError: 'engine_down' }));
    });

    it("reports a changed host key against the stored location's fingerprint", async () => {
      const stored: SshStackHostLocation = { kind: 'ssh', ...draft(), hostKeyFingerprint: 'SHA256:other' };
      expect(await checkStackLocation(draft(), undefined, checkDeps(stored))).toMatchObject({
        kind: 'host_key_changed',
        confirmed: 'SHA256:other',
        fingerprint: hostFingerprint,
      });
    });
  });
  describe('through a listener (stand-in)', () => {
    let testnet: Awaited<ReturnType<typeof createTestnet>>;
    let clientDht: DHT;
    let listener: Awaited<ReturnType<typeof startStandInListener>>;
    const clientKeys = DHT.keyPair(randomBytes(32));
    const strangerKeys = DHT.keyPair(randomBytes(32));
    const allowed = new Set([clientKeys.publicKey.toString('hex')]);
    const opened: Duplex[] = [];
    /** The HyperDHT streams under each link, newest last. */
    const streams: { destroy(): void }[] = [];
    const connections: SshConnection[] = [];

    /** Main's `openLink` with the link process's work done in this process; rejects as `openStackLink` does. */
    const openLinkAs =
      (keys: { publicKey: Buffer; secretKey: Buffer }) =>
      async (listenerKey: string): Promise<Duplex> => {
        let stream;
        try {
          stream = await openListenerStream(clientDht, Buffer.from(listenerKey, 'hex'), keys, LINK_CONNECT_TIMEOUT_MS);
        } catch (error) {
          if (error instanceof LinkConnectError) throw new StackLinkError(linkFailureReason(error.code), error.code);
          throw error;
        }
        stream.on('error', () => {});
        streams.push(stream);
        const [linkSide, mainSide] = fakePortPair();
        void bridgeStreamToPort(stream, linkSide);
        const duplex = portDuplex(mainSide);
        opened.push(duplex);
        return duplex;
      };
    const openLink = openLinkAs(clientKeys);

    const connectViaListener = async (): Promise<SshConnection> => {
      const conn = await connectSsh(
        {
          username: os.userInfo().username,
          privateKey: fs.readFileSync(path.join(dir, 'client'), 'utf8'),
          sock: await openLink(listener.publicKey),
        },
        (fingerprint) => fingerprint === hostFingerprint
      );
      connections.push(conn);
      return conn;
    };

    beforeAll(async () => {
      testnet = await createTestnet(3);
      clientDht = new DHT({ bootstrap: testnet.bootstrap });
      listener = await startStandInListener({
        bootstrap: testnet.bootstrap,
        keyPair: DHT.keyPair(randomBytes(32)),
        sshd: { host: '127.0.0.1', port },
        allowed,
      });
    }, 60_000);

    afterAll(async () => {
      for (const conn of connections) conn.close();
      for (const duplex of opened) duplex.destroy();
      await listener?.close();
      await clientDht?.destroy({ force: true });
      await testnet?.destroy();
    }, 30_000);

    it('pins the host key through the listener', async () => {
      const conn = await connectViaListener();
      expect(conn.hostKeyFingerprint).toBe(hostFingerprint);
      await expect(
        connectSsh(
          { username: os.userInfo().username, privateKey: fs.readFileSync(path.join(dir, 'client'), 'utf8'), sock: await openLink(listener.publicKey) },
          () => false
        )
      ).rejects.toThrow();
    }, 30_000);

    it('reports closed when the listener side ends the stream', async () => {
      const conn = await connectViaListener();
      listener.endSshdSides();
      await conn.closed;
    }, 30_000);

    it('runs a stack script', async () => {
      const conn = await connectViaListener();
      fs.writeFileSync(path.join(stackRoot(), 'scripts', 'echo.sh'), 'printf "%s|" "$PWD" "$@"; IFS= read -r l; printf "%s\\n" "$l"; exit 3\n');
      const commands = sshStackCommands({ exec: conn.exec, stackRoot: stackRoot(), envProfiles: async () => null });
      const out: string[] = [];
      const code = await commands.runScript('scripts/echo.sh', ['a b'], {
        env: {},
        input: '{"k":1}',
        timeoutMs: 10_000,
        timeoutLine: '',
        onStdout: (line) => out.push(line),
        onStderr: () => undefined,
      });
      expect(code).toBe(3);
      expect(out).toEqual([`${stackRoot()}|a b|{"k":1}`]);
    }, 30_000);

    it('reads and writes over SFTP', async () => {
      const conn = await connectViaListener();
      const files = sftpStackFiles(conn.sftp, { stackRoot: stackRoot(), userContentRoot: async () => path.join(dir, 'content') });
      // Larger than the link's credit window, so flow control is exercised end to end.
      const big = 'x'.repeat(3 * 1024 * 1024);
      await files.writeText('data', 'link/big.txt', big);
      expect(fs.readFileSync(path.join(stackRoot(), 'data/link/big.txt'), 'utf8')).toBe(big);
      expect(await files.readText('data', 'link/big.txt')).toBe(big);
      await files.remove('data', 'link');
    }, 60_000);

    it('forwards a published port', async () => {
      const echo = net.createServer((socket) => socket.on('data', (d) => socket.write(`hermes:${d.toString()}`)));
      await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
      const servicePort = (echo.address() as net.AddressInfo).port;
      const status = {
        version: SOVEREIGN_AGENT_STACK_VERSION,
        images: {},
        project: 'sovereign-agent-stack',
        host: { os: 'darwin', arch: 'arm64' },
        engine: true,
        services: [{ name: 'hermes', state: 'running', ports: [{ host_ip: '127.0.0.1', host: servicePort, container: 8642, protocol: 'tcp' }] }],
      };
      fs.writeFileSync(path.join(stackRoot(), 'scripts', 'status.sh'), `[ "$1" = --json ] || exit 2\necho '${JSON.stringify(status)}'\n`);
      fs.writeFileSync(
        path.join(stackRoot(), 'scripts', 'credentials.sh'),
        `[ "$1" = --json ] || exit 2\necho '{"HERMES_DASHBOARD_PASSWORD":"pw","HERMES_DASHBOARD_HANDOFF_SECRET":null,"API_SERVER_KEY":"key","LLM_PROXY_ADMIN_TOKEN":"tok"}'\n`
      );
      const host = await createSshStackHost({ connection: await connectViaListener(), stackRoot: stackRoot(), hostLabel: 'listener-test' });
      try {
        const local = host.endpoints.port('gateway');
        const answer = await new Promise<string>((resolve, reject) => {
          const socket = net.connect(local, '127.0.0.1', () => socket.write('ping'));
          socket.once('data', (d) => (socket.end(), resolve(d.toString())));
          socket.once('error', reject);
        });
        expect(answer).toBe('hermes:ping');
      } finally {
        await host.close();
        await new Promise((resolve) => echo.close(resolve));
      }
    }, 30_000);

    it('installs a release through the stand-in install.sh', async () => {
      await installThroughStandIn(await connectViaListener(), 'installed-via-listener');
    }, 60_000);

    /** Selects a stand-in stack in `name` through the listener, as the stored location. */
    const selectThroughListener = async (name: string) => {
      const folder = path.join(dir, name);
      const stack = await standInStack(folder);
      stored.location = {
        kind: 'ssh',
        host: 'listener',
        via: { kind: 'listener', listenerKey: listener.publicKey },
        user: os.userInfo().username,
        key: { kind: 'file', path: path.join(dir, 'client') },
        stackFolder: folder,
        hostKeyFingerprint: hostFingerprint,
      } satisfies SshStackHostLocation;
      const selected = await selectStackHost({
        connect: connectSsh,
        readKeyFile: (file: string) => fs.promises.readFile(file, 'utf8'),
        agentSocket: (): string | undefined => undefined,
        createHost: createSshStackHost,
        openLink,
        homeDir: os.homedir(),
        version: SOVEREIGN_AGENT_STACK_VERSION,
      });
      if (selected.kind !== 'ssh') throw new Error(`not selected: ${JSON.stringify(selected)}`);
      return { host: selected.host, stack };
    };

    it('carries a reverse forward through the listener, and a dropped link re-binds its port', async () => {
      const first = await connectViaListener();
      const reverse = reverseForwards(first);
      const echo = await exposeAndAsk(reverse, 'link');
      try {
        streams.at(-1)!.destroy();
        await first.closed;
        reverse.detach();
        const second = await connectViaListener();
        const changes = await reverse.attach(second);
        // Recorded for the plan's Q2: the listener's TCP connection to sshd ends with the stream,
        // and sshd frees the port with it.
        expect(changes).toEqual([]);
        expect(await askAt(echo.remote, 'back')).toBe('link:back');
      } finally {
        await reverse.close();
        await echo.close();
      }
    }, 60_000);

    it('a dropped link reconnects', async () => {
      const { host, stack } = await selectThroughListener('link-reconnect-stack');
      try {
        const local = host.endpoints.port('gateway');
        expect(await healthThrough(local)).toBe(200);
        const before = streams.length;
        const reconnecting = nextLinkState((state) => state?.state === 'reconnecting');
        streams.at(-1)!.destroy();
        await reconnecting;
        const open = nextLinkState((state) => state?.state === 'open');
        reconnectStackHostNow();
        await open;
        expect(streams.length).toBe(before + 1);
        expect(connectedSshStackHost()?.endpoints.port('gateway')).toBe(local);
        expect(await healthThrough(local)).toBe(200);
      } finally {
        await closeStackHost();
        stored.location = undefined;
        await stack.close();
      }
    }, 60_000);

    it('a key revoked during the gap stops reconnecting', async () => {
      const { stack } = await selectThroughListener('link-revoked-stack');
      const key = clientKeys.publicKey.toString('hex');
      try {
        const reconnecting = nextLinkState((state) => state?.state === 'reconnecting');
        streams.at(-1)!.destroy();
        await reconnecting;
        allowed.delete(key);
        const stopped = nextLinkState((state) => state?.state === 'stopped');
        reconnectStackHostNow();
        expect(await stopped).toMatchObject({ state: 'stopped', reason: 'listener_refused' });
      } finally {
        allowed.add(key);
        await closeStackHost();
        stored.location = undefined;
        await stack.close();
      }
    }, 90_000);

    it("refuses a client key the listener doesn't allow", async () => {
      const location: SshStackHostLocation = {
        kind: 'ssh',
        host: 'listener',
        via: { kind: 'listener', listenerKey: listener.publicKey },
        user: os.userInfo().username,
        key: { kind: 'file', path: path.join(dir, 'client') },
        stackFolder: path.join(dir, 'refused-stack'),
        hostKeyFingerprint: hostFingerprint,
      };
      const refusedBefore = listener.refused;
      const result = await connectSshStackLocation(location, {
        connect: connectSsh,
        readKeyFile: (file: string) => fs.promises.readFile(file, 'utf8'),
        agentSocket: (): string | undefined => undefined,
        createHost: createSshStackHost,
        openLink: openLinkAs(strangerKeys),
        homeDir: os.homedir(),
        version: SOVEREIGN_AGENT_STACK_VERSION,
      });
      expect(result).toMatchObject({ ok: false, reason: 'listener_refused' });
      expect(listener.refused).toBeGreaterThan(refusedBefore);
    }, 90_000);
  });

  // The stack's own listener code (CR 0045, stack v0.3.18) on a local testnet, from
  // STACK_LISTENER_SRC: the stack checkout's compose/ssh-listener. Skipped without it.
  describe.skipIf(!STACK_LISTENER_SRC)("through the stack's listener", () => {
    let testnet: Awaited<ReturnType<typeof createTestnet>>;
    let clientDht: DHT;
    let server: { publicKey: Buffer; close: () => Promise<void> };
    let listenerKey: string;
    const clientKeys = DHT.keyPair(randomBytes(32));
    const strangerKeys = DHT.keyPair(randomBytes(32));
    const opened: Duplex[] = [];
    const connections: SshConnection[] = [];

    const openLinkAs =
      (keys: { publicKey: Buffer; secretKey: Buffer }) =>
      async (key: string): Promise<Duplex> => {
        let stream;
        try {
          stream = await openListenerStream(clientDht, Buffer.from(key, 'hex'), keys, LINK_CONNECT_TIMEOUT_MS);
        } catch (error) {
          if (error instanceof LinkConnectError) throw new StackLinkError(linkFailureReason(error.code), error.code);
          throw error;
        }
        stream.on('error', () => {});
        const [linkSide, mainSide] = fakePortPair();
        void bridgeStreamToPort(stream, linkSide);
        const duplex = portDuplex(mainSide);
        opened.push(duplex);
        return duplex;
      };

    const location = (stackFolder: string): SshStackHostLocation => ({
      kind: 'ssh',
      host: 'stack-listener',
      via: { kind: 'listener', listenerKey },
      user: os.userInfo().username,
      key: { kind: 'file', path: path.join(dir, 'client') },
      stackFolder,
      hostKeyFingerprint: hostFingerprint,
    });

    const connectDeps = (keys: { publicKey: Buffer; secretKey: Buffer }) => ({
      connect: async (...args: Parameters<typeof connectSsh>) => {
        const conn = await connectSsh(...args);
        connections.push(conn);
        return conn;
      },
      readKeyFile: (file: string) => fs.promises.readFile(file, 'utf8'),
      agentSocket: (): string | undefined => undefined,
      createHost: createSshStackHost,
      openLink: openLinkAs(keys),
      homeDir: os.homedir(),
      version: SOVEREIGN_AGENT_STACK_VERSION,
    });

    beforeAll(async () => {
      // The stack's server.mjs and lib.mjs import hyperdht; this repo's copy serves them.
      const code = path.join(dir, 'stack-listener');
      const data = path.join(dir, 'stack-listener-data');
      fs.mkdirSync(code);
      fs.mkdirSync(data);
      for (const name of ['server.mjs', 'lib.mjs']) fs.copyFileSync(path.join(STACK_LISTENER_SRC!, name), path.join(code, name));
      fs.symlinkSync(path.resolve('node_modules'), path.join(code, 'node_modules'), 'dir');
      fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ sshd: `127.0.0.1:${port}` }));
      fs.writeFileSync(
        path.join(data, 'allowed.json'),
        JSON.stringify({ keys: [{ key: clientKeys.publicKey.toString('hex'), name: 'boundary-test' }] })
      );
      testnet = await createTestnet(3);
      clientDht = new DHT({ bootstrap: testnet.bootstrap });
      const { startServer } = await import(/* @vite-ignore */ path.join(code, 'server.mjs'));
      server = await startServer({ dir: data, dht: new DHT({ bootstrap: testnet.bootstrap }) });
      listenerKey = server.publicKey.toString('hex');
    }, 60_000);

    afterAll(async () => {
      for (const conn of connections) conn.close();
      for (const duplex of opened) duplex.destroy();
      await server?.close();
      await clientDht?.destroy({ force: true });
      await testnet?.destroy();
    }, 30_000);

    it('opens a stored listener location at the pinned version', async () => {
      const folder = path.join(dir, 'listener-stack');
      fs.mkdirSync(path.join(folder, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(folder, '.stack-version'), `${SOVEREIGN_AGENT_STACK_VERSION}\n`);
      const status = { version: SOVEREIGN_AGENT_STACK_VERSION, project: 'p', engine: true, services: [] as unknown[] };
      fs.writeFileSync(path.join(folder, 'scripts', 'status.sh'), `echo '${JSON.stringify(status)}'\n`);
      const selected = await connectSshStackLocation(location(folder), connectDeps(clientKeys));
      expect(selected.ok).toBe(true);
      if (!selected.ok) return;
      try {
        expect(await selected.host.files.readText('stack', '.stack-version')).toBe(`${SOVEREIGN_AGENT_STACK_VERSION}\n`);
      } finally {
        await selected.host.close();
      }
    }, 60_000);

    it("carries a reverse forward through the stack's listener", async () => {
      const conn = await connectSsh(
        {
          username: os.userInfo().username,
          privateKey: fs.readFileSync(path.join(dir, 'client'), 'utf8'),
          sock: await openLinkAs(clientKeys)(listenerKey),
        },
        (fingerprint) => fingerprint === hostFingerprint
      );
      connections.push(conn);
      const reverse = reverseForwards(conn);
      const echo = await exposeAndAsk(reverse, 'stack-listener');
      await reverse.close();
      await echo.close();
    }, 60_000);

    it("refuses a client key the stack's listener doesn't allow", async () => {
      const result = await connectSshStackLocation(location(path.join(dir, 'refused-stack')), connectDeps(strangerKeys));
      expect(result).toMatchObject({ ok: false, reason: 'listener_refused' });
    }, 90_000);
  });
});
