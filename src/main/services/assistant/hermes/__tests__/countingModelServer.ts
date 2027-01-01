/**
 * A fake local model server for the workload stack test. It reports `parallel: 1` the way LM
 * Studio does, streams `ok` to every completion and counts the completions in flight. A reply
 * still being written sends a chunk with an empty delta at intervals, as a generating model sends
 * tokens, so the caller's stale timer doesn't end it.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface CountingModelServer {
  port: number;
  /** The most completions that were in flight at once. */
  maxInFlight: number;
  /** The session header of each completion request, in arrival order. */
  sessions: Array<string | undefined>;
  close: () => Promise<void>;
}

export interface CountingModelServerOptions {
  model: string;
  sessionHeader: string;
  /** How long the reply to the n-th completion (from 0) takes. */
  replyDelayMs: (n: number) => number;
  /** How often a reply still being written sends an empty chunk. */
  chunkEveryMs: number;
}

export async function startCountingModelServer(options: CountingModelServerOptions): Promise<CountingModelServer> {
  const { model } = options;
  const chunk = (delta: Record<string, unknown>, finish: string | null): string => {
    const body = { id: 'x', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] };
    return `data: ${JSON.stringify(body)}\n\n`;
  };
  const state = { inFlight: 0, maxInFlight: 0, sessions: [] as Array<string | undefined> };
  const server = http.createServer((req, res) => {
    const json = (body: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    // LM Studio's own list, which Boundary reads the parallel count from.
    if (req.method === 'GET' && req.url === '/api/v1/models') {
      json({ models: [{ key: model, loaded_instances: [{ id: model, config: { context_length: 128000, parallel: 1 } }] }] });
      return;
    }
    if (req.method === 'GET') {
      json({ object: 'list', data: [{ id: model, object: 'model', context_length: 128000 }] });
      return;
    }
    const delay = options.replyDelayMs(state.sessions.length);
    state.sessions.push(req.headers[options.sessionHeader.toLowerCase()] as string | undefined);
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    let writing: ReturnType<typeof setInterval> | undefined;
    let reply: ReturnType<typeof setTimeout> | undefined;
    // Also a caller that hangs up mid-reply.
    res.once('close', () => {
      clearInterval(writing);
      clearTimeout(reply);
      state.inFlight -= 1;
    });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writing = setInterval(() => res.write(chunk({}, null)), options.chunkEveryMs);
      reply = setTimeout(() => {
        clearInterval(writing);
        res.end(chunk({ role: 'assistant', content: 'ok' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
      }, delay);
    });
  });
  // Docker Desktop forwards host.docker.internal to the Mac's loopback.
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    get maxInFlight() {
      return state.maxInFlight;
    },
    sessions: state.sessions,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
