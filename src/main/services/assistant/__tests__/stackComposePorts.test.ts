import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { arePortsAvailable } from '../stackCompose';

describe('arePortsAvailable', () => {
  const servers: net.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  });

  async function listen(host: string): Promise<number> {
    const server = net.createServer();
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    return (server.address() as net.AddressInfo).port;
  }

  it('counts a port another program holds on 0.0.0.0 as taken', async () => {
    const port = await listen('0.0.0.0');
    expect(await arePortsAvailable({ api: port } as never)).toBe(false);
  });
});
