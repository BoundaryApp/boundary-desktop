import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { portInUse } from '../portInUse';

describe('portInUse', () => {
  const servers: net.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  });

  async function listen(host?: string): Promise<number> {
    const server = net.createServer();
    servers.push(server);
    await new Promise<void>((resolve) =>
      host ? server.listen(0, host, resolve) : server.listen(0, resolve),
    );
    return (server.address() as net.AddressInfo).port;
  }

  it('reports a wildcard listener as in use', async () => {
    expect(await portInUse(await listen('0.0.0.0'))).toBe(true);
  });

  it('reports a 127.0.0.1 listener as in use', async () => {
    expect(await portInUse(await listen('127.0.0.1'))).toBe(true);
  });

  it('reports a free port as free', async () => {
    const port = await listen('127.0.0.1');
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    expect(await portInUse(port)).toBe(false);
  });
});
