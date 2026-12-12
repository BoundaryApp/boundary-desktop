import net from 'node:net';

function listenOnce(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRINUSE'));
    server.listen(port, host, () => server.close(() => resolve(false)));
  });
}

/**
 * True when something listens on `port` on 127.0.0.1 or on 0.0.0.0. Both are tried because macOS
 * lets a loopback bind succeed beside a wildcard listener. Only EADDRINUSE counts as in use.
 */
export async function portInUse(port: number): Promise<boolean> {
  if (await listenOnce(port, '127.0.0.1')) return true;
  return listenOnce(port, '0.0.0.0');
}
