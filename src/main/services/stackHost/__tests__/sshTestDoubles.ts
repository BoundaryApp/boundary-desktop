import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import { duplexPair, PassThrough, type Duplex } from 'node:stream';
import type { SshExec } from '../sshStackCommands';
import type { SftpOps } from '../sshStackFiles';

// SFTP as OpenSSH's sftp-server answers it, over this machine's files: a missing path is status 2
// (NO_SUCH_FILE), any other failure status 4 (FAILURE), `mkdir` makes one folder, `readdir` leaves
// out `.` and `..`, and rename is `posix-rename@openssh.com`, which replaces a file. The real
// client against a real sshd is covered by sshConnection.sshd.test.ts.
export function sftpOverLocalFiles(): SftpOps & { calls: string[] } {
  const calls: string[] = [];
  const wrap =
    <A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      calls.push(name);
      try {
        return await fn(...args);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 2 : 4;
        throw Object.assign(new Error((error as Error).message), { code });
      }
    };
  return {
    calls,
    readFile: wrap('readFile', (file: string) => fsp.readFile(file)),
    writeFile: wrap('writeFile', (file: string, data: Buffer, mode?: number) => fsp.writeFile(file, data, { mode })),
    stat: wrap('stat', (file: string) => fsp.stat(file)),
    lstat: wrap('lstat', (file: string) => fsp.lstat(file)),
    realpath: wrap('realpath', (file: string) => fsp.realpath(file)),
    readdir: wrap('readdir', (folder: string) => fsp.readdir(folder)),
    mkdir: wrap('mkdir', (folder: string, mode?: number) => fsp.mkdir(folder, { mode })),
    chmod: wrap('chmod', (file: string, mode: number) => fsp.chmod(file, mode)),
    rename: wrap('rename', (from: string, to: string) => fsp.rename(from, to)),
    unlink: wrap('unlink', (file: string) => fsp.unlink(file)),
    rmdir: wrap('rmdir', (folder: string) => fsp.rmdir(folder)),
  };
}

// Stands in for sshd: runs the command through `/bin/sh -c`, as a login shell runs `ssh host cmd`.
// On abort it ends the command's whole process group and answers at once, as a closed channel
// does. Records every command.
// `shell` stands in for the user's login shell and `env` for the environment sshd gives it.
export function shExec(
  host: { shell?: string; env?: NodeJS.ProcessEnv } = {}
): { exec: SshExec; commands: string[] } {
  const commands: string[] = [];
  const shell = host.shell ?? '/bin/sh';
  const exec: SshExec = (command, options) =>
    new Promise((resolve) => {
      commands.push(command);
      const child = spawn(shell, ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'], detached: true, env: host.env ?? process.env });
      child.stdout.on('data', options.onStdout);
      child.stderr.on('data', options.onStderr);
      options.signal?.addEventListener(
        'abort',
        () => {
          process.kill(-child.pid!, 'SIGTERM');
          resolve({ exitCode: null });
        },
        { once: true }
      );
      child.on('close', (code) => resolve({ exitCode: code }));
      // A command that exits without reading its input closes the pipe under a pending write.
      // sshd drops that input too; the exit code still arrives through 'close'.
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.input ?? '');
    });
  return { exec, commands };
}

// Stands in for `openStackLink`: resolves a Duplex, as the link client does once the listener's
// stream is open, or rejects with the error it throws (`StackLinkError`, `StackLinkKeyError`).
export function fakeOpenLink(outcome?: Error): { openLink: (listenerKey: string) => Promise<Duplex>; keys: string[]; links: Duplex[] } {
  const keys: string[] = [];
  const links: Duplex[] = [];
  return {
    keys,
    links,
    openLink: async (listenerKey: string) => {
      keys.push(listenerKey);
      if (outcome) throw outcome;
      const link = new PassThrough();
      links.push(link);
      return link;
    },
  };
}

// Two connected streams where closing either end closes the other, as a TCP socket's peer or an
// SSH channel's far end sees a close.
export function linkedPair(): [Duplex, Duplex] {
  const [a, b] = duplexPair();
  a.once('close', () => b.destroy());
  b.once('close', () => a.destroy());
  return [a, b];
}

// Stands in for the reverse-forward half of an SSH connection, as ssh2 1.16.0 talks to OpenSSH:
// `forwardIn(port)` binds the host's 127.0.0.1 and resolves the bound port (0 picks a free one);
// a port already bound, or `held`, fails, and so does every request when `refused`, since
// OpenSSH answers both with REQUEST_FAILURE. `incoming(destPort)` delivers a connection as sshd
// does to a bound port; one for a port nothing bound is never emitted (ssh2 drops it). A refusal
// carries `code: 'request_failed'`, as SshConnection tags ssh2's "Unable to bind" for a
// REQUEST_FAILURE reply. After `drop()` requests fail as ssh2 fails them once the connection has
// closed ("No response from server"), with no code.
export function fakeReverseConnection(options: { held?: Iterable<number>; refused?: boolean; firstFree?: number } = {}) {
  const held = new Set(options.held ?? []);
  const bound = new Set<number>();
  const requests: number[] = [];
  const released: number[] = [];
  let nextFree = options.firstFree ?? 50_000;
  let handler: ((destPort: number, accept: () => Duplex, reject: () => void) => void) | null = null;
  let dropped = false;
  const requestFailed = (port: number) =>
    Promise.reject(Object.assign(new Error(`Unable to bind to 127.0.0.1:${port}`), { code: 'request_failed' }));
  return {
    drop(): void {
      dropped = true;
    },
    held,
    bound,
    requests,
    released,
    forwardIn(port: number): Promise<number> {
      requests.push(port);
      if (dropped) return Promise.reject(new Error('No response from server'));
      if (options.refused) return requestFailed(port);
      if (port === 0) {
        while (held.has(nextFree) || bound.has(nextFree)) nextFree++;
        port = nextFree++;
      } else if (held.has(port) || bound.has(port)) {
        return requestFailed(port);
      }
      bound.add(port);
      return Promise.resolve(port);
    },
    unforwardIn(port: number): Promise<void> {
      released.push(port);
      bound.delete(port);
      return Promise.resolve();
    },
    onForwardedConnection(fn: (destPort: number, accept: () => Duplex, reject: () => void) => void): void {
      handler = fn;
    },
    /** The host-side end of an accepted connection, or null when the client rejected it. */
    incoming(destPort: number): Duplex | null {
      if (!bound.has(destPort) || !handler) return null;
      let hostSide: Duplex | null = null;
      handler(
        destPort,
        () => {
          const [ours, theirs] = linkedPair();
          hostSide = ours;
          return theirs;
        },
        () => undefined
      );
      return hostSide;
    },
  };
}
