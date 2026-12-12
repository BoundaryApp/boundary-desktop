import { spawn } from 'node:child_process';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CALLBACK_PROBE_SCRIPT, probeCallbacks, type CallbackProbeHost } from '../callbackProbe';
import type { StackEngineKind } from '../../../../shared/stackCapabilities';
import { reverseForwards, type ReverseForwards } from '../sshReverseForwards';
import { fakeReverseConnection } from './sshTestDoubles';

/** Runs the probe script with this machine's python3, as `python3 - <args>` reads it from stdin. */
function runScript(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(CALLBACK_PROBE_SCRIPT);
  });
}

/** A listener that answers each line with `reply(line)`, as the probe's own listener does. */
async function lineListener(reply: (line: string) => string): Promise<{ port: number; close: () => void }> {
  const server = net.createServer((socket) => {
    let buffered = '';
    socket.on('data', (d) => {
      buffered += d.toString();
      const end = buffered.indexOf('\n');
      if (end >= 0) socket.end(`${reply(buffered.slice(0, end))}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
}

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe('the callback probe script (run in hermes)', () => {
  it('exits 0 when the listener answers ok to its nonce', async () => {
    const listener = await lineListener((line) => (line === 'n0nce' ? 'ok' : 'no'));
    try {
      const result = await runScript([String(listener.port), 'n0nce', '127.0.0.1']);
      expect(result).toMatchObject({ code: 0, stderr: '' });
    } finally {
      listener.close();
    }
  });

  it('exits 11 with one line when nothing listens on the port', async () => {
    const result = await runScript([String(await closedPort()), 'n0nce', '127.0.0.1']);
    expect(result.code).toBe(11);
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
    expect(result.stderr).toMatch(/^callback probe: can't connect to 127\.0\.0\.1:\d+/);
  });

  it('exits 12 with one line when the listener refuses the nonce', async () => {
    const listener = await lineListener(() => 'no');
    try {
      const result = await runScript([String(listener.port), 'wrong', '127.0.0.1']);
      expect(result.code).toBe(12);
      expect(result.stderr.trim().split('\n')).toEqual(["callback probe: the listener answered 'no'"]);
    } finally {
      listener.close();
    }
  });

  it('exits 10 with one line when an argument is missing or not a port', async () => {
    for (const args of [[], ['123'], ['x', 'n0nce'], ['70000', 'n0nce'], ['²', 'n0nce']]) {
      const result = await runScript(args);
      expect(result.code).toBe(10);
      expect(result.stderr.trim().split('\n')).toEqual(['callback probe: usage: python3 - PORT NONCE [HOST]']);
    }
  });
});

type Exec = (args: string[], input: string | undefined) => Promise<{ code: number | null; stderr?: string }>;

/**
 * A host whose `compose exec` does what the probe script does in JS: it reaches the remote port
 * through the fake connection's `incoming`, sends the nonce from its arguments and exits 0 on
 * `ok`. `exec` replaces that.
 */
function fakeHost(
  conn: ReturnType<typeof fakeReverseConnection>,
  exec?: Exec,
  engineKind: StackEngineKind = 'docker-engine'
): CallbackProbeHost & { calls: string[][] } {
  const calls: string[][] = [];
  const reach: Exec = async (args) => {
    const [port, nonce] = args.slice(-2);
    const channel = conn.incoming(Number(port));
    if (!channel) return { code: 11, stderr: "callback probe: can't connect" };
    const answer = await new Promise<string>((resolve) => {
      let got = '';
      channel.on('data', (d) => (got += d.toString()));
      channel.once('close', () => resolve(got));
      channel.once('end', () => resolve(got));
      channel.write(`${nonce}\n`);
    });
    return answer.trim() === 'ok' ? { code: 0 } : { code: 12, stderr: `callback probe: the listener answered '${answer.trim()}'` };
  };
  return {
    calls,
    commands: {
      composeStreaming: async (args, options = {}) => {
        calls.push(args);
        const { code, stderr = '' } = await (exec ?? reach)(args, options.input);
        return { stdout: '', stderr, code, cancelled: false };
      },
    },
    status: () => ({ engineKind }),
  };
}

describe('probeCallbacks', () => {
  let reverse: ReverseForwards | null = null;
  afterEach(async () => {
    vi.useRealTimers();
    await reverse?.close();
    reverse = null;
  });

  it('is on when the nonce arrives through a forward, and withdraws the forward', async () => {
    const conn = fakeReverseConnection();
    reverse = reverseForwards(conn);
    const host = fakeHost(conn);
    expect(await probeCallbacks(host, reverse)).toEqual({ state: 'on' });
    const [args] = host.calls;
    expect(args.slice(0, 5)).toEqual(['exec', '-T', 'hermes', 'python3', '-']);
    expect(args).toHaveLength(7);
    expect(conn.bound.size).toBe(0);
    expect(conn.released).toHaveLength(1);
  });

  it("is pending while Compose says hermes isn't running, or is restarting", async () => {
    for (const stderr of ['service "hermes" is not running', 'Error response from daemon: Container abc is restarting, wait until the container is running']) {
      const conn = fakeReverseConnection();
      reverse = reverseForwards(conn);
      const host = fakeHost(conn, async () => ({ code: 1, stderr }));
      expect(await probeCallbacks(host, reverse)).toEqual({ state: 'pending' });
      expect(conn.bound.size).toBe(0);
      await reverse.close();
    }
  });

  it("is off with containers_cannot_reach when the script can't connect or hears the wrong answer", async () => {
    for (const code of [11, 12]) {
      const conn = fakeReverseConnection();
      reverse = reverseForwards(conn);
      const host = fakeHost(conn, async () => ({ code, stderr: 'callback probe: …' }));
      expect(await probeCallbacks(host, reverse)).toEqual({ state: 'off', reason: 'containers_cannot_reach', engineKind: 'docker-engine' });
      expect(conn.bound.size).toBe(0);
      await reverse.close();
    }
  });

  it('is off with containers_cannot_reach when the exec passes its time limit', async () => {
    const conn = fakeReverseConnection();
    reverse = reverseForwards(conn);
    const host = fakeHost(conn, async () => ({ code: 124 }));
    expect(await probeCallbacks(host, reverse)).toEqual({ state: 'off', reason: 'containers_cannot_reach', engineKind: 'docker-engine' });
  });

  it('is on when the nonce arrived even though the exec then passed its time limit', async () => {
    const conn = fakeReverseConnection();
    reverse = reverseForwards(conn);
    const reach = fakeHost(conn);
    const host = fakeHost(conn, async (args, input) => {
      await reach.commands.composeStreaming(args, { input });
      return { code: 124 };
    });
    expect(await probeCallbacks(host, reverse)).toEqual({ state: 'on' });
  });

  it("doesn't count an exit 0 whose nonce never reached the listener", async () => {
    const conn = fakeReverseConnection();
    reverse = reverseForwards(conn);
    const host = fakeHost(conn, async () => ({ code: 0 }));
    expect(await probeCallbacks(host, reverse)).toEqual({ state: 'off', reason: 'containers_cannot_reach', engineKind: 'docker-engine' });
  });

  it('is off with remote_forwarding_refused when sshd refuses the forward', async () => {
    const conn = fakeReverseConnection({ refused: true });
    reverse = reverseForwards(conn);
    const host = fakeHost(conn);
    expect(await probeCallbacks(host, reverse)).toEqual({ state: 'off', reason: 'remote_forwarding_refused' });
    expect(host.calls).toEqual([]);
  });

  it('is pending when the connection is gone, since a reconnect probes again', async () => {
    reverse = reverseForwards(null);
    const host = fakeHost(fakeReverseConnection());
    expect(await probeCallbacks(host, reverse)).toEqual({ state: 'pending' });
  });

  it('is pending for an exec that fails for another reason', async () => {
    const conn = fakeReverseConnection();
    reverse = reverseForwards(conn);
    const host = fakeHost(conn, async () => {
      throw new Error('channel open failure');
    });
    expect(await probeCallbacks(host, reverse)).toEqual({ state: 'pending' });
    expect(conn.bound.size).toBe(0);
  });

  it("names the host's engine from its last status when containers can't reach the forward", async () => {
    for (const engineKind of ['docker-desktop', 'podman-rootless', 'unknown'] as const) {
      const conn = fakeReverseConnection();
      reverse = reverseForwards(conn);
      const host = fakeHost(conn, async () => ({ code: 11 }), engineKind);
      expect(await probeCallbacks(host, reverse)).toEqual({ state: 'off', reason: 'containers_cannot_reach', engineKind });
      await reverse.close();
    }
  });

  it('passes the script on stdin and gives the exec its time limit', async () => {
    const conn = fakeReverseConnection();
    reverse = reverseForwards(conn);
    let seen: { input?: string; timeout?: number } = {};
    const host: CallbackProbeHost = {
      commands: {
        composeStreaming: async (_args, options = {}) => {
          seen = { input: options.input, timeout: options.timeout };
          return { stdout: '', stderr: '', code: 124, cancelled: false };
        },
      },
      status: () => ({ engineKind: 'unknown' }),
    };
    await probeCallbacks(host, reverse, { timeoutMs: 1234 });
    expect(seen).toEqual({ input: CALLBACK_PROBE_SCRIPT, timeout: 1234 });
  });
});
