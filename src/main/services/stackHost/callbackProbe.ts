import { randomBytes } from 'node:crypto';
import net from 'node:net';
import type { CallbackState } from '../../../shared/stackCapabilities';
import { SCRIPT_TIMED_OUT } from './localScript';
import { ReverseForwardError, type ReverseForwards } from './sshReverseForwards';
import type { StackStatus } from './sshStackHost';
import type { StackCommands } from './types';

/**
 * Run in `hermes` as `python3 - PORT NONCE [HOST]`, from stdin, so no shell on the way quotes
 * it. Connects to `HOST:PORT` (`host.docker.internal` unless a test names another), sends the
 * nonce and exits 0 when the listener answers `ok`. Every failure prints one line to stderr:
 * 10 bad arguments, 11 no connection, 12 any other answer (a wrong nonce, or something other
 * than Boundary's listener on the port).
 */
export const CALLBACK_PROBE_SCRIPT = `import socket
import sys

def fail(code, line):
    sys.stderr.write("callback probe: " + line + chr(10))
    sys.exit(code)

try:
    args = sys.argv[1:]
    if len(args) not in (2, 3) or not (args[0].isascii() and args[0].isdigit()) or not 0 < int(args[0]) < 65536:
        fail(10, "usage: python3 - PORT NONCE [HOST]")
    port, nonce = int(args[0]), args[1]
    host = args[2] if len(args) == 3 else "host.docker.internal"
    try:
        conn = socket.create_connection((host, port), timeout=5)
    except Exception as error:
        fail(11, "can't connect to %s:%d (%s)" % (host, port, type(error).__name__))
    answer = b""
    try:
        conn.sendall(nonce.encode() + b"\\n")
        while b"\\n" not in answer and len(answer) < 64:
            chunk = conn.recv(64)
            if not chunk:
                break
            answer += chunk
    except Exception as error:
        fail(12, "no answer (%s)" % type(error).__name__)
    finally:
        conn.close()
    said = answer.decode("utf-8", "replace").strip()
    if said != "ok":
        fail(12, "the listener answered %r" % said)
except SystemExit:
    raise
except Exception as error:
    fail(12, "failed (%s)" % type(error).__name__)
`;

/** What the probe uses of a stack host. */
export interface CallbackProbeHost {
  commands: Pick<StackCommands, 'composeStreaming'>;
  /** The host's last status; its engine goes in a `containers_cannot_reach` answer. */
  status(): Pick<StackStatus, 'engineKind'>;
}

export interface CallbackProbeOptions {
  /** Time limit for the `compose exec`, which includes the script's 5 s connect timeout. */
  timeoutMs?: number;
}

/**
 * Over a link `compose exec` takes a few seconds before the script runs, and an `off` result
 * stays until the next reconnect, so the limit is wider than the plan's 10 s.
 */
const DEFAULT_TIMEOUT_MS = 20_000;
const SCRIPT_CANNOT_CONNECT = 11;
const SCRIPT_BAD_ANSWER = 12;

/** A one-shot listener: answers `ok` to a line that is the nonce, `no` to anything else. */
async function nonceListener(nonce: string): Promise<{ port: number; heard: () => boolean; close: () => void }> {
  let heard = false;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5_000, () => socket.destroy());
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      const end = buffered.indexOf('\n');
      if (end < 0) {
        if (buffered.length > 256) socket.destroy();
        return;
      }
      const match = buffered.slice(0, end) === nonce;
      if (match) heard = true;
      socket.end(match ? 'ok\n' : 'no\n');
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    heard: () => heard,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

/**
 * Checks that the stack host's containers reach this computer through a reverse forward (remote
 * stack plan, phase 6b): opens a one-shot listener here, exposes it, and runs
 * {@link CALLBACK_PROBE_SCRIPT} in `hermes` against `host.docker.internal:<remote port>`. `on`
 * only when the listener heard the nonce and the script exited 0. `pending` when Hermes isn't
 * running yet or the exec couldn't run, since the start flow and the next reconnect probe again.
 * The probe's forward is withdrawn every time.
 */
export async function probeCallbacks(
  host: CallbackProbeHost,
  reverse: ReverseForwards,
  options: CallbackProbeOptions = {}
): Promise<CallbackState> {
  const nonce = randomBytes(16).toString('hex');
  const listener = await nonceListener(nonce);
  try {
    let remote: number;
    try {
      remote = await reverse.expose(listener.port);
    } catch (error) {
      if (error instanceof ReverseForwardError && error.code === 'remote_forwarding_refused') {
        return { state: 'off', reason: 'remote_forwarding_refused' };
      }
      return { state: 'pending' };
    }
    let result: { code: number | null };
    try {
      result = await host.commands.composeStreaming(['exec', '-T', 'hermes', 'python3', '-', String(remote), nonce], {
        input: CALLBACK_PROBE_SCRIPT,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
    } catch {
      return { state: 'pending' };
    }
    // The nonce arriving is the proof, whatever the exec's exit (a slow link can pass its limit after).
    if (listener.heard()) return { state: 'on' };
    const cannotReach: CallbackState = { state: 'off', reason: 'containers_cannot_reach', engineKind: host.status().engineKind };
    if (result.code === 0) return cannotReach;
    if (result.code === SCRIPT_CANNOT_CONNECT || result.code === SCRIPT_BAD_ANSWER || result.code === SCRIPT_TIMED_OUT) {
      return cannotReach;
    }
    // Compose's `service "hermes" is not running` (exit 1), a restarting container, or an exec
    // that didn't start: the probe runs again when Hermes is healthy or after a reconnect.
    return { state: 'pending' };
  } finally {
    // Withdrawn first, so the forward never points at a local port the OS could hand out again.
    await reverse.withdraw(listener.port).catch((): void => undefined);
    listener.close();
  }
}
