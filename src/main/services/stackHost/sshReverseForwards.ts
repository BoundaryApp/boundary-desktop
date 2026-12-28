import net from 'node:net';
import type { Duplex } from 'node:stream';

/**
 * The reverse-forward half of an SSH connection (`SshConnection`): `tcpip-forward` requests bound
 * on the host's 127.0.0.1, and the connections sshd opens back for them.
 */
export interface ReverseForwardConnection {
  /** Binds `127.0.0.1:port` on the host (0 for any free port) and resolves the bound port. */
  forwardIn(port: number): Promise<number>;
  unforwardIn(port: number): Promise<void>;
  /** Called for each connection sshd opens to a bound port; `accept` gives its channel. */
  onForwardedConnection(fn: (destPort: number, accept: () => Duplex, reject: () => void) => void): void;
}

/** A listener on this computer whose remote port moved after a reconnect. */
export type ReverseForwardChange = { localPort: number; from: number; to: number };

export type ReverseForwardErrorCode =
  /** sshd refuses remote forwards (`AllowTcpForwarding local` or `no`, `no-port-forwarding`, `PermitListen`). */
  | 'remote_forwarding_refused'
  /** No SSH connection is attached. */
  | 'not_connected';

export class ReverseForwardError extends Error {
  readonly code: ReverseForwardErrorCode;
  constructor(code: ReverseForwardErrorCode, message: string) {
    super(message);
    this.name = 'ReverseForwardError';
    this.code = code;
  }
}

export interface ReverseForwards {
  /**
   * Binds a port on the host's 127.0.0.1 that reaches `localPort` on this computer's loopback, and
   * resolves the remote port: `localPort` when it is free on the host, any free port otherwise.
   * Exposing a port again gives the same remote port.
   */
  expose(localPort: number): Promise<number>;
  /** The remote port that reaches `localPort`, or undefined when it isn't exposed. */
  remotePort(localPort: number): number | undefined;
  /** Unbinds the remote port and forgets it. */
  withdraw(localPort: number): Promise<void>;
  /**
   * Binds every exposed port again on a new connection, asking for the remote port it had. A port
   * the old session still holds is asked for again after 2, 5 and 10 s, then any free port is
   * taken; each moved port is reported in the result and to {@link onChange}. Rejects with
   * `remote_forwarding_refused`, and forgets every port, when the host refuses remote forwards.
   */
  attach(conn: ReverseForwardConnection): Promise<ReverseForwardChange[]>;
  /** Ends every carried connection; the remote ports are kept for the next {@link attach}. */
  detach(): void;
  onChange(fn: (changes: ReverseForwardChange[]) => void): () => void;
  /** Unbinds every port and ends every connection; later exposes reject. */
  close(): Promise<void>;
}

export interface ReverseForwardsDeps {
  connectLocal(port: number): Duplex;
  sleep(ms: number): Promise<void>;
}

const LOOPBACK = '127.0.0.1';
/** Waits before asking again for a remote port the dropped session may still hold (plan Q2). */
const REBIND_WAITS_MS = [2_000, 5_000, 10_000];

const defaultDeps: ReverseForwardsDeps = {
  connectLocal: (port) => net.connect(port, LOOPBACK),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const refused = () =>
  new ReverseForwardError(
    'remote_forwarding_refused',
    "The SSH server doesn't allow forwards back to this computer. Set AllowTcpForwarding yes in its sshd_config."
  );

/**
 * Reverse forwards over an SSH connection, as `ssh -R 127.0.0.1:PORT:127.0.0.1:PORT` makes for
 * each listener. The table of exposed ports outlives the connection: {@link ReverseForwards.detach}
 * and {@link ReverseForwards.attach} move it to a new one. Null starts detached.
 */
export function reverseForwards(initial: ReverseForwardConnection | null, deps: ReverseForwardsDeps = defaultDeps): ReverseForwards {
  let conn: ReverseForwardConnection | null = null;
  /** Local port → remote port bound for it. */
  const exposed = new Map<number, number>();
  const pending = new Map<number, Promise<number>>();
  const open = new Set<Duplex>();
  const listeners = new Set<(changes: ReverseForwardChange[]) => void>();
  let closed = false;

  const localFor = (remote: number): number | undefined => {
    for (const [local, bound] of exposed) if (bound === remote) return local;
    return undefined;
  };

  const carry = (local: number, channel: Duplex) => {
    const socket = deps.connectLocal(local);
    for (const stream of [channel, socket]) {
      open.add(stream);
      stream.on('error', () => stream.destroy());
    }
    channel.once('close', () => {
      open.delete(channel);
      socket.destroy();
    });
    socket.once('close', () => {
      open.delete(socket);
      channel.destroy();
    });
    channel.pipe(socket).pipe(channel);
  };

  const listen = (target: ReverseForwardConnection) => {
    target.onForwardedConnection((destPort, accept, reject) => {
      // A connection from a connection this table has left, or for a port it didn't bind.
      const local = conn === target && !closed ? localFor(destPort) : undefined;
      if (local === undefined) return reject();
      carry(local, accept());
    });
  };

  /**
   * The bound port; `failed` when sshd answered REQUEST_FAILURE (busy or refused), which
   * SshConnection tags `request_failed`; `lost` for any other failure, which is the connection
   * closing under the request.
   */
  const tryBind = (target: ReverseForwardConnection, port: number): Promise<number | 'failed' | 'lost'> =>
    target.forwardIn(port).then(
      (bound): number => bound,
      (error: unknown): 'failed' | 'lost' => ((error as { code?: unknown }).code === 'request_failed' ? 'failed' : 'lost')
    );

  const lost = () => new ReverseForwardError('not_connected', 'The SSH connection closed while binding.');

  /**
   * OpenSSH answers a busy port and a refusal alike, so after a failure ask for any port: a bind
   * means the port was busy (the probe bind is returned to the caller to keep or release).
   */
  const anyPort = async (target: ReverseForwardConnection): Promise<number> => {
    const bound = await tryBind(target, 0);
    if (bound === 'lost') throw lost();
    if (bound === 'failed') throw refused();
    return bound;
  };

  const bindNew = async (local: number): Promise<number> => {
    const target = conn;
    if (!target) throw new ReverseForwardError('not_connected', 'No SSH connection is attached.');
    const first = await tryBind(target, local);
    if (first === 'lost') throw lost();
    const remote = first === 'failed' ? await anyPort(target) : first;
    if (conn !== target || closed) {
      await target.unforwardIn(remote).catch((): void => undefined);
      throw new ReverseForwardError('not_connected', 'The SSH connection changed while binding.');
    }
    exposed.set(local, remote);
    return remote;
  };

  const rebind = async (target: ReverseForwardConnection, local: number, wanted: number): Promise<number> => {
    const first = await tryBind(target, wanted);
    if (first === 'lost') throw lost();
    if (first !== 'failed') return wanted;
    // Busy, not refused: release the probe port and wait for the old session to let go.
    const probe = await anyPort(target);
    await target.unforwardIn(probe).catch((): void => undefined);
    for (const wait of REBIND_WAITS_MS) {
      await deps.sleep(wait);
      if (conn !== target) throw lost();
      const again = await tryBind(target, wanted);
      if (again === 'lost') throw lost();
      if (again !== 'failed') return wanted;
    }
    return anyPort(target);
  };

  if (initial) {
    conn = initial;
    listen(initial);
  }

  return {
    expose(local) {
      if (closed) return Promise.reject(new Error('The SSH reverse forwards are closed'));
      const existing = exposed.get(local);
      if (existing !== undefined && conn) return Promise.resolve(existing);
      let started = pending.get(local);
      if (!started) {
        started = bindNew(local).finally(() => pending.delete(local));
        pending.set(local, started);
      }
      return started;
    },
    remotePort: (local) => exposed.get(local),
    async withdraw(local) {
      // An expose in flight would set the entry after this deletes it.
      const inFlight = pending.get(local);
      if (inFlight) await inFlight.catch((): void => undefined);
      const remote = exposed.get(local);
      exposed.delete(local);
      if (remote !== undefined && conn) await conn.unforwardIn(remote).catch((): void => undefined);
    },
    async attach(target) {
      conn = target;
      listen(target);
      const changes: ReverseForwardChange[] = [];
      try {
        for (const [local, wanted] of [...exposed]) {
          const remote = await rebind(target, local, wanted);
          if (conn !== target) return changes;
          if (!exposed.has(local)) {
            // Withdrawn while it was being bound again.
            await target.unforwardIn(remote).catch((): void => undefined);
            continue;
          }
          exposed.set(local, remote);
          if (remote !== wanted) changes.push({ localPort: local, from: wanted, to: remote });
        }
      } catch (error) {
        // A refusal from the connection still attached; a lost one keeps the table for the next.
        if (error instanceof ReverseForwardError && error.code === 'remote_forwarding_refused' && conn === target) {
          exposed.clear();
        }
        throw error;
      }
      if (changes.length) for (const fn of listeners) fn(changes);
      return changes;
    },
    detach() {
      conn = null;
      for (const stream of open) stream.destroy();
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async close() {
      closed = true;
      await Promise.allSettled(pending.values());
      for (const stream of open) stream.destroy();
      const target = conn;
      if (target) await Promise.allSettled([...exposed.values()].map((remote) => target.unforwardIn(remote)));
      exposed.clear();
      conn = null;
    },
  };
}
