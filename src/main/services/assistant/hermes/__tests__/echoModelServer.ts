/** An OpenAI-compatible server over the test packages' stand-in (devEcho.ts), for stack tests. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { echoReply, globalEchoClock, recordEchoRequest } from '../../../inference/confidential/devEcho';

export async function startEchoModelServer(model: string): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model', context_length: 128000 }] }));
      return;
    }
    const chunks: Buffer[] = [];
    const caller = new AbortController();
    res.once('close', () => caller.abort());
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean; model?: string };
      const reply = echoReply(recordEchoRequest(body, Date.now()), body, caller.signal, globalEchoClock);
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      if (reply.body) Readable.fromWeb(reply.body as ReadableStream).pipe(res);
      else res.end();
    });
  });
  // Docker Desktop forwards host.docker.internal to the Mac's loopback.
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
