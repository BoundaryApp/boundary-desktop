import { randomUUID } from 'node:crypto';
import type http from 'node:http';

/**
 * Keeps a streaming request alive while it waits at the model gate. Hermes drops a request after
 * 300 s without a chat chunk, and llm-proxy after 600 s without headers. SSE comments don't reset
 * Hermes's clock; a chunk with an empty delta does. The first chunk sends the 200, so a failure
 * after it has to go into the stream too.
 */

/** How long a request waits before its first empty chunk, and between chunks. */
const KEEP_ALIVE_MS = 20_000;
/** The most of a refusal's body read to find its message. */
const MAX_REFUSAL_BYTES = 64 * 1024;

export interface ReplyError {
  message: string;
  type: string;
  /** Hermes decides by this whether to retry, compress or give up. */
  code: string | number;
}

export class HeldReply {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly id = `chatcmpl-${randomUUID()}`;
  private sent = false;

  constructor(private readonly res: http.ServerResponse) {}

  /** The 200 and the event-stream headers are out. */
  get started(): boolean {
    return this.sent;
  }

  /** Starts a wait. */
  keepAlive(model: string): void {
    this.stop();
    this.timer = setInterval(() => {
      this.write({
        id: this.id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: {}, finish_reason: null }],
      });
    }, KEEP_ALIVE_MS);
  }

  /** Ends the wait. From here the server's silence reaches Hermes, which notices a hung server. */
  stop(): void {
    clearInterval(this.timer);
  }

  /** Ends a started reply with an error, which Hermes reads as it would an HTTP one. */
  fail(error: ReplyError): void {
    if (this.res.destroyed) return;
    this.write({ error });
    this.res.end();
  }

  private write(event: unknown): void {
    // Writing to a closed reply would emit an error nobody listens for.
    if (this.res.destroyed) return;
    if (!this.sent) {
      this.sent = true;
      this.res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    }
    this.res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
}

export function isEventStream(response: Response): boolean {
  return /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '');
}

/** The body's text, or null when it breaks off or is longer than a refusal should be. */
async function readShortBody(response: Response, onChunk: () => void): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks).toString('utf8');
      onChunk();
      size += value.length;
      if (size > MAX_REFUSAL_BYTES) {
        void reader.cancel().catch((): undefined => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
}

/**
 * What an upstream's refusal says went wrong: its own message, type and code where its JSON body
 * has them (`{error: {…}}`, `{error: "…"}` or the fields at the top level), else `fallback`'s.
 */
export async function readRefusal(response: Response, fallback: ReplyError, onChunk: () => void): Promise<ReplyError> {
  const text = await readShortBody(response, onChunk);
  let body: unknown;
  try {
    body = JSON.parse(text ?? '');
  } catch {
    return fallback;
  }
  if (typeof body !== 'object' || body === null) return fallback;
  const nested = (body as { error?: unknown }).error;
  const fields = (
    typeof nested === 'string' ? { message: nested } : typeof nested === 'object' && nested !== null ? nested : body
  ) as Partial<Record<keyof ReplyError, unknown>>;
  const { message, type, code } = fields;
  return {
    message: typeof message === 'string' && message ? message : fallback.message,
    type: typeof type === 'string' && type ? type : fallback.type,
    code: (typeof code === 'string' && code) || typeof code === 'number' ? code : fallback.code,
  };
}
