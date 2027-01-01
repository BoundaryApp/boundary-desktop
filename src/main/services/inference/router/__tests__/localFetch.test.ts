import http from 'node:http';
import net, { type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localFetch } from '../localFetch';

const servers: http.Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    })
  );
});

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
}

const never = (): AbortSignal => new AbortController().signal;
const init = (signal = never()) => ({ method: 'POST', headers: { 'X-Team': 'blue' }, body: '{"text":"é"}', signal });
const closed = (socket: Socket): Promise<void> => new Promise((resolve) => socket.once('close', () => resolve()));

describe('localFetch', () => {
  it('sends the method, headers and body, and returns the status, headers and body', async () => {
    let seen: unknown;
    const url = await serve(async (req, res) => {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      seen = { method: req.method, url: req.url, team: req.headers['x-team'], length: req.headers['content-length'], body };
      res.writeHead(429, { 'Content-Type': 'application/json' }).end('{"busy":true}');
    });
    const response = await localFetch(url, init());
    expect(seen).toEqual({ method: 'POST', url: '/v1/chat/completions', team: 'blue', length: '13', body: '{"text":"é"}' });
    expect(response.status).toBe(429);
    expect(response.ok).toBe(false);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ busy: true });
  });

  it('hands over each part of the reply as it arrives', async () => {
    let finish!: () => void;
    const url = await serve((_req, res) => {
      res.write('one');
      finish = () => res.end('two');
    });
    const reader = (await localFetch(url, init())).body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('one');
    finish();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('two');
    expect((await reader.read()).done).toBe(true);
  });

  it('waits past fetch’s 300 s for headers, and as long between chunks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    let reached!: (res: http.ServerResponse) => void;
    const arrived = new Promise<http.ServerResponse>((resolve) => (reached = resolve));
    const url = await serve((_req, res) => reached(res));
    const pending = localFetch(url, init());
    const res = await arrived;
    await vi.advanceTimersByTimeAsync(900_000);
    res.write('late');
    const reader = (await pending).body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('late');
    await vi.advanceTimersByTimeAsync(900_000);
    res.end();
    expect((await reader.read()).done).toBe(true);
  });

  // Node closes the request on a 101 it didn't ask for, with neither a response nor an error.
  it('rejects when the server closes without a response it can use', async () => {
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () =>
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(localFetch(`http://127.0.0.1:${port}/v1/chat/completions`, init())).rejects.toThrow(
        'closed before a response'
      );
    } finally {
      server.close();
    }
  });

  it('rejects when the server can’t be reached', async () => {
    const url = await serve(() => undefined);
    const server = servers.pop()!;
    await new Promise((resolve) => server.close(resolve));
    await expect(localFetch(url, init())).rejects.toThrow();
  });

  it('sends nothing when its signal has already aborted', async () => {
    const handler = vi.fn();
    const url = await serve(handler);
    await expect(localFetch(url, init(AbortSignal.abort()))).rejects.toMatchObject({ name: 'AbortError' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('closes the socket when aborted before the headers', async () => {
    let reached!: (socket: Socket) => void;
    const arrived = new Promise<Socket>((resolve) => (reached = resolve));
    const url = await serve((req) => reached(req.socket));
    const controller = new AbortController();
    const pending = localFetch(url, init(controller.signal));
    const failed = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    const gone = closed(await arrived);
    controller.abort();
    await failed;
    await gone;
  });

  it('fails the body and closes the socket when aborted mid-reply', async () => {
    let gone!: Promise<void>;
    const url = await serve((req, res) => {
      gone = closed(req.socket);
      res.write('one');
    });
    const controller = new AbortController();
    const reader = (await localFetch(url, init(controller.signal))).body!.getReader();
    await reader.read();
    controller.abort();
    await expect(reader.read()).rejects.toThrow();
    await gone;
  });

  it('closes the socket when the body is cancelled', async () => {
    let gone!: Promise<void>;
    const url = await serve((req, res) => {
      gone = closed(req.socket);
      res.write('one');
    });
    const response = await localFetch(url, init());
    await response.body!.cancel();
    await gone;
  });

  it('fails the body when the server drops the connection', async () => {
    let drop!: () => void;
    const url = await serve((req, res) => {
      res.write('one');
      drop = () => req.socket.destroy();
    });
    const reader = (await localFetch(url, init())).body!.getReader();
    await reader.read();
    drop();
    await expect(reader.read()).rejects.toThrow();
  });

  it('returns a redirect as it is', async () => {
    const handler = vi.fn<http.RequestListener>((_req, res) => {
      res.writeHead(307, { Location: '/elsewhere' }).end();
    });
    const response = await localFetch(await serve(handler), init());
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/elsewhere');
    await response.text();
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([204, 205, 304])('returns %i without a body', async (status) => {
    const url = await serve((_req, res) => {
      res.writeHead(status).end();
    });
    const response = await localFetch(url, init());
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
  });

  it('rejects a status no Response can carry', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(799).end('odd');
    });
    await expect(localFetch(url, init())).rejects.toThrow();
  });
});
