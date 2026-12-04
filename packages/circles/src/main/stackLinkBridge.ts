import {
  CreditWindow,
  LINK_CHUNK_BYTES,
  LinkOverrunError,
  ReceiveWindow,
  type LinkFrame,
  type LinkPort,
} from '../shared';
import type { ListenerStream } from './stackLinkConnect';

/**
 * Joins a DHT stream to a link port: the mirror image of `portDuplex` on main's side, with the
 * same credit rules. The stream is paused whenever main holds no credit for more bytes, and
 * credit for bytes written to the stream goes back to main only once the stream accepted them
 * (`write` returned true, or `drain` fired), so neither process buffers more than one window.
 * `closed` resolves when the stream closes, with the byte counts each way.
 */
export function bridgeStreamToPort(
  stream: ListenerStream,
  port: LinkPort
): { closed: Promise<{ sent: number; received: number }> } {
  const sendWindow = new CreditWindow();
  const receiveWindow = new ReceiveWindow();
  let sent = 0;
  let received = 0;
  let pending: Buffer | null = null;
  let streamEnded = false;
  let endPosted = false;
  let unconsumed = 0;
  let portClosed = false;
  let peerEnded = false;

  const post = (frame: LinkFrame) => {
    if (!portClosed) port.postMessage(frame);
  };
  const closePort = () => {
    if (portClosed) return;
    portClosed = true;
    port.close();
  };
  const consume = (n: number) => {
    const credit = receiveWindow.consumed(n);
    if (credit > 0) post({ t: 'credit', n: credit });
  };

  let streamClosed = false;
  let resolveClosed!: (v: { sent: number; received: number }) => void;
  const closed = new Promise<{ sent: number; received: number }>((resolve) => (resolveClosed = resolve));

  /** Once the stream has closed and its last bytes are out (or the port is gone), ends the link. */
  const finishIfDone = () => {
    if (!streamClosed || (pending && !portClosed)) return;
    if (!endPosted) {
      endPosted = true;
      post({ t: 'end' });
    }
    closePort();
    resolveClosed({ sent, received });
  };

  /** Posts as much of `pending` as credit allows; pauses the stream while any is left or credit is out. */
  const pump = () => {
    while (pending && pending.length > 0 && sendWindow.available > 0) {
      const n = sendWindow.take(Math.min(LINK_CHUNK_BYTES, pending.length));
      post({ t: 'data', b: new Uint8Array(pending.subarray(0, n)) });
      sent += n;
      pending = n === pending.length ? null : pending.subarray(n);
    }
    if (pending && pending.length === 0) pending = null;
    // `end` carries no bytes, so it needs no credit.
    if (!pending && streamEnded && !endPosted) {
      endPosted = true;
      post({ t: 'end' });
    }
    if (pending || sendWindow.available === 0) stream.pause();
    else stream.resume();
    finishIfDone();
  };

  stream.once('close', () => {
    streamClosed = true;
    finishIfDone();
  });

  stream.on('data', (chunk: Buffer) => {
    pending = pending ? Buffer.concat([pending, chunk]) : chunk;
    pump();
  });
  stream.on('end', () => {
    streamEnded = true;
    pump();
  });
  stream.on('error', (err: Error & { code?: unknown }) => {
    post({ t: 'error', code: typeof err.code === 'string' ? err.code : 'STREAM_ERROR' });
    endPosted = true;
    pending = null;
    closePort();
  });
  stream.on('drain', () => {
    if (unconsumed === 0) return;
    const n = unconsumed;
    unconsumed = 0;
    consume(n);
  });

  const fail = (code: string) => {
    post({ t: 'error', code });
    endPosted = true;
    stream.destroy();
    closePort();
  };

  port.on('message', ({ data: frame }) => {
    if (portClosed) return;
    // After the stream is gone only credit matters: it lets the last pending bytes out.
    if (stream.destroyed && frame?.t !== 'credit') return;
    switch (frame?.t) {
      case 'data': {
        const b = frame.b;
        if (peerEnded) return;
        if (!(b instanceof Uint8Array) || b.length > LINK_CHUNK_BYTES) return fail('LINK_PROTOCOL');
        try {
          receiveWindow.received(b.length);
        } catch (err) {
          return fail(err instanceof LinkOverrunError ? err.code : 'LINK_PROTOCOL');
        }
        received += b.length;
        if (stream.write(Buffer.from(b.buffer, b.byteOffset, b.byteLength))) consume(b.length);
        else unconsumed += b.length;
        return;
      }
      case 'credit':
        if (!Number.isSafeInteger(frame.n) || frame.n <= 0) return fail('LINK_PROTOCOL');
        sendWindow.grant(frame.n);
        pump();
        return;
      case 'end':
        peerEnded = true;
        stream.end();
        return;
      case 'error':
        stream.destroy();
        return;
      default:
        fail('LINK_PROTOCOL');
    }
  });
  port.on('close', () => {
    portClosed = true;
    stream.destroy();
  });
  port.start();

  return { closed };
}
