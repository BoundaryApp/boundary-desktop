import type { OpenCodeClient } from '../openCodeClient';
import type { OpenCodeEvent } from '../openCodeEvents';

/** A made-up OpenCode 2.5.1: JSON routes, and an event stream the test writes to. */
export function openCodeFake(routes: Record<string, unknown> = {}) {
  const gets: string[] = [];
  const dials: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fake = {
    routes,
    gets,
    dials,
    streams,
    closed: 0,
    /** What the next dial of `/api/event` answers, when not a stream. */
    refuse: null as Response | Error | null,
    write(text: string) {
      streams.at(-1)?.enqueue(new TextEncoder().encode(text));
    },
    connect() {
      fake.write('data: {"id":"evt_0","type":"server.connected","data":{}}\n\n');
    },
    emit(type: string, data: OpenCodeEvent['data']) {
      fake.write(`data: ${JSON.stringify({ id: 'evt_1', created: 1, type, data })}\n\n`);
    },
    client: async (): Promise<OpenCodeClient> => ({
      base: 'http://127.0.0.1:14096',
      headers: { Authorization: 'Basic eA==' },
      fetchFn: async (url) => {
        dials.push(url);
        if (fake.refuse instanceof Error) throw fake.refuse;
        if (fake.refuse) return fake.refuse;
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => void streams.push(controller),
          cancel: () => {
            fake.closed += 1;
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      },
      getJson: async (path) => {
        gets.push(path);
        const key = Object.keys(fake.routes).find((route) => path.startsWith(route));
        return key ? fake.routes[key] : null;
      },
    }),
  };
  return fake;
}

/** Lets promise chains and stream reads finish without moving fake time. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}
