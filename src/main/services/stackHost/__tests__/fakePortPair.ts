import { EventEmitter } from 'node:events';
import type { LinkFrame, LinkPort } from '../../../../../packages/circles/src/shared/stackLinkWire';

/**
 * One end of a fake `MessageChannelMain`, behaving as `MessagePortMain` does where the link code
 * depends on it:
 *
 * - Each posted frame is structured-cloned and delivered to the other end on its own
 *   `setImmediate`, in posting order, as a `{ data }` message event.
 * - Messages that arrive before `start()` are queued and delivered after it.
 * - `close()` on either end closes both: posting from either end does nothing after it, and each
 *   end emits `close` once, on a `setImmediate`. Frames posted before the close are still
 *   delivered first, as a Mojo pipe delivers what was written before the peer closed. A started
 *   end gets them; frames still queued on an unstarted end are dropped.
 *
 * Tests may read `posted` for every frame this end sent, in order.
 */
export class FakePort extends EventEmitter implements LinkPort {
  readonly posted: LinkFrame[] = [];
  peer!: FakePort;
  closed = false;
  private started = false;
  private queue: LinkFrame[] = [];

  postMessage(frame: LinkFrame): void {
    if (this.closed) return;
    const data = structuredClone(frame);
    this.posted.push(data);
    const peer = this.peer;
    setImmediate(() => peer.deliver(data));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const queued = this.queue;
    this.queue = [];
    for (const data of queued) setImmediate(() => this.emitMessage(data));
  }

  close(): void {
    if (this.closed) return;
    for (const end of [this, this.peer]) {
      end.closed = true;
      end.queue = [];
      setImmediate(() => end.emit('close'));
    }
  }

  private deliver(data: LinkFrame): void {
    if (this.started) this.emitMessage(data);
    else if (!this.closed) this.queue.push(data);
  }

  private emitMessage(data: LinkFrame): void {
    this.emit('message', { data });
  }
}

/** Two connected fake ports, like the `port1` and `port2` of a `MessageChannelMain`. */
export function fakePortPair(): [FakePort, FakePort] {
  const a = new FakePort();
  const b = new FakePort();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

/** Resolves after `rounds` turns of `setImmediate`, letting queued frames and their replies land. */
export async function settle(rounds = 50): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}
