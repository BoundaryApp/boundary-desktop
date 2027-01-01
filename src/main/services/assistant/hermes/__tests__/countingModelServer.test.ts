import { afterEach, describe, expect, it } from 'vitest';
import { startCountingModelServer, type CountingModelServer } from './countingModelServer';

let server: CountingModelServer | undefined;

afterEach(async () => {
  await server?.close();
});

async function start(): Promise<string> {
  server = await startCountingModelServer({
    model: 'm',
    sessionHeader: 'X-Session',
    replyDelayMs: () => 30,
    chunkEveryMs: 5,
  });
  return `http://127.0.0.1:${server.port}/v1`;
}

const complete = (base: string, session: string, signal?: AbortSignal): Promise<Response> =>
  fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'X-Session': session }, body: '{}', signal });

describe('the counting model server', () => {
  it('counts completions in flight and streams empty chunks until the reply', async () => {
    const base = await start();
    const replies = await Promise.all(['a', 'b'].map((session) => complete(base, session)));
    const texts = await Promise.all(replies.map((reply) => reply.text()));

    expect(server?.maxInFlight).toBe(2);
    expect([...(server?.sessions ?? [])].sort()).toEqual(['a', 'b']);
    for (const text of texts) {
      expect(text).toContain('"delta":{}');
      expect(text).toContain('"content":"ok"');
      expect(text).toContain('[DONE]');
    }
  });

  it('stops counting a reply that has ended, and one the caller gave up', async () => {
    const base = await start();
    const gone = new AbortController();
    const first = await complete(base, 'a', gone.signal);
    gone.abort();
    await expect(first.text()).rejects.toThrow();
    await (await complete(base, 'b')).text();
    await (await complete(base, 'c')).text();

    expect(server?.maxInFlight).toBe(1);
  });
});
