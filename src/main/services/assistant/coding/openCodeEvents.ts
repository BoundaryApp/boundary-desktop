import { errorName } from '../../../../shared/utils/errorText';
import { isRecord } from '../../../../shared/utils/isRecord';
import { persistDebugLog } from '../../../persistDebugLog';
import { openCodeClient, type OpenCodeClient } from './openCodeClient';

/**
 * OpenCode 2.x's event stream, `GET /api/event` (checked at v2.5.1). It is open while a coding
 * task is followed. The server sends only the types asked for and answers 400 to one it doesn't
 * know. Nothing is replayed, so a follower reads the session again on each connect.
 */

const OPENCODE_EVENT_TYPES = [
  'session.created',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.step.started',
  'session.step.ended',
  'session.step.failed',
  'session.text.started',
  'session.text.delta',
  'session.text.ended',
  'session.reasoning.started',
  'session.reasoning.delta',
  'session.reasoning.ended',
  'session.tool.input.started',
  'session.tool.input.delta',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
  'session.retry.scheduled',
  'session.compaction.started',
  'session.compaction.ended',
  'session.compaction.failed',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
] as const;

const OPENCODE_EVENT_PATH = `/api/event?${OPENCODE_EVENT_TYPES.map((type) => `types=${type}`).join('&')}`;

/** OpenCode sends a heartbeat every 15 s. */
export const STREAM_SILENT_MS = 40_000;
const REDIAL_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
/** A finished tool's event carries its whole output; one past this is skipped. */
const MAX_FRAME_CHARS = 8 * 1024 * 1024;

export interface OpenCodeEvent {
  type: string;
  data: Record<string, unknown>;
}

export interface OpenCodeFollower {
  /** The sessions it follows; events that name none of them are dropped unparsed. */
  sessionIds(): Iterable<string>;
  /** The stream is open, for the first time or again. */
  onConnected(): void;
  onEvent(event: OpenCodeEvent): void;
  /** OpenCode refused the stream; it isn't tried again. */
  onUnavailable(reason: string): void;
}

/** The `data:` payloads of an event stream, from its text in chunks of any size. */
export class SseFrames {
  private buffer = '';
  private skipping = false;

  constructor(private readonly maxChars = MAX_FRAME_CHARS) {}

  push(text: string): string[] {
    const frames: string[] = [];
    // The end of a frame can be split across chunks, so look from just before the new text.
    let from = Math.max(0, this.buffer.length - 1);
    this.buffer += text;
    for (;;) {
      const end = this.buffer.indexOf('\n\n', from);
      if (end < 0) break;
      const frame = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      from = 0;
      if (this.skipping) {
        this.skipping = false;
        continue;
      }
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (data.length > 0) frames.push(data.join('\n'));
    }
    if (this.buffer.length > this.maxChars) {
      this.skipping = true;
      this.buffer = this.buffer.slice(-1);
    }
    return frames;
  }
}

class Refused extends Error {}

export class OpenCodeEventStream {
  private readonly followers = new Set<OpenCodeFollower>();
  private connection: AbortController | null = null;
  private connected = false;
  private redialTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;

  constructor(private readonly client: () => Promise<OpenCodeClient> = openCodeClient) {}

  /** Follows until the returned function is called. The last to leave closes the stream. */
  follow(follower: OpenCodeFollower): () => void {
    this.followers.add(follower);
    if (this.connected) follower.onConnected();
    else if (!this.connection && !this.redialTimer) void this.dial();
    return () => {
      this.followers.delete(follower);
      if (this.followers.size === 0) this.close();
    };
  }

  private close(): void {
    if (this.redialTimer) clearTimeout(this.redialTimer);
    this.redialTimer = null;
    this.connection?.abort();
    this.connection = null;
    this.connected = false;
    this.failures = 0;
  }

  private async dial(): Promise<void> {
    const connection = new AbortController();
    this.connection = connection;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const heard = (): void => {
      clearTimeout(silence);
      silence = setTimeout(() => connection.abort(), STREAM_SILENT_MS);
    };
    let reason = 'ended';
    heard();
    try {
      const client = await this.client();
      const response = await client.fetchFn(`${client.base}${OPENCODE_EVENT_PATH}`, {
        headers: { ...client.headers, Accept: 'text/event-stream' },
        signal: connection.signal,
      });
      if (response.status >= 400 && response.status < 500) throw new Refused(`status ${response.status}`);
      if (!response.ok || !response.body) throw new Error('no stream');
      if (!response.headers.get('content-type')?.includes('text/event-stream')) {
        void response.body.cancel().catch((): void => undefined);
        throw new Refused('not an event stream');
      }
      const reader = response.body.getReader();
      const stop = (): void => void reader.cancel().catch((): void => undefined);
      connection.signal.addEventListener('abort', stop, { once: true });
      const decoder = new TextDecoder();
      const frames = new SseFrames();
      while (!connection.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        heard();
        for (const frame of frames.push(decoder.decode(value, { stream: true }))) {
          if (connection.signal.aborted) break;
          this.take(frame);
        }
      }
    } catch (error) {
      if (error instanceof Refused) {
        if (this.connection === connection) this.refuse(error.message);
        return;
      }
      reason = errorName(error);
    } finally {
      clearTimeout(silence);
    }
    // Closed by its last follower, or replaced since.
    if (this.connection !== connection) return;
    connection.abort();
    this.connection = null;
    this.connected = false;
    const wait = REDIAL_MS[Math.min(this.failures, REDIAL_MS.length - 1)];
    this.failures += 1;
    persistDebugLog('coding', 'opencode stream dropped', { reason, failures: this.failures });
    this.redialTimer = setTimeout(() => {
      this.redialTimer = null;
      void this.dial();
    }, wait);
  }

  private refuse(reason: string): void {
    persistDebugLog('coding', 'opencode stream refused', { reason });
    const followers = [...this.followers];
    this.followers.clear();
    this.close();
    for (const follower of followers) follower.onUnavailable(reason);
  }

  private take(frame: string): void {
    const connectedFrame = !this.connected && frame.includes('"server.connected"');
    const wanted = connectedFrame
      ? []
      : [...this.followers].filter((follower) => [...follower.sessionIds()].some((id) => frame.includes(id)));
    if (!connectedFrame && wanted.length === 0) return;
    let event: unknown;
    try {
      event = JSON.parse(frame);
    } catch {
      return;
    }
    if (!isRecord(event) || typeof event.type !== 'string') return;
    if (event.type === 'server.connected') {
      this.connected = true;
      this.failures = 0;
      for (const follower of [...this.followers]) follower.onConnected();
      return;
    }
    if (!isRecord(event.data)) return;
    for (const follower of wanted) follower.onEvent({ type: event.type, data: event.data });
  }
}

let shared: OpenCodeEventStream | null = null;

/** The app's one stream; every followed task shares it. */
export function openCodeEventStream(): OpenCodeEventStream {
  shared ??= new OpenCodeEventStream();
  return shared;
}
