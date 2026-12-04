import { Duplex } from 'node:stream';
import {
  CreditWindow,
  LINK_CHUNK_BYTES,
  ReceiveWindow,
  type LinkFrame,
  type LinkPort,
} from '@boundary/circles/shared';

type Callback = (err?: Error | null) => void;

function linkError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/**
 * A byte stream over a link port, for `ssh2` to use as its `sock`. The other end of the port
 * runs the same protocol (see `LinkFrame`).
 *
 * Flow control is credit-based both ways. A `_write` posts its bytes in chunks of at most
 * LINK_CHUNK_BYTES while send credit lasts and holds its callback until every byte is posted,
 * so the writer stops once the peer stops granting. Received bytes count as consumed when
 * `push` accepts them without asking to stop, or otherwise on the next `_read`; only consumed
 * bytes earn the peer more credit. That bounds what either side buffers to one window plus the
 * readable high-water mark.
 */
export function portDuplex(port: LinkPort): Duplex {
  const sendWindow = new CreditWindow();
  const receiveWindow = new ReceiveWindow();
  let held: { chunk: Buffer; offset: number; cb: Callback } | null = null;
  let unconsumed = 0;
  let peerEnded = false;
  let endSent = false;
  let portClosed = false;

  const post = (frame: LinkFrame) => {
    if (!portClosed) port.postMessage(frame);
  };

  const consume = (n: number) => {
    const credit = receiveWindow.consumed(n);
    if (credit > 0) post({ t: 'credit', n: credit });
  };

  /** Posts as much of the held write as credit allows, then releases its callback when done. */
  const pump = () => {
    while (held && sendWindow.available > 0) {
      const want = Math.min(LINK_CHUNK_BYTES, held.chunk.length - held.offset);
      const n = sendWindow.take(want);
      // A copy of exactly this chunk: structured clone would otherwise carry the whole
      // backing buffer of the caller's write, which the caller may also reuse.
      post({ t: 'data', b: new Uint8Array(held.chunk.subarray(held.offset, held.offset + n)) });
      held.offset += n;
      if (held.offset >= held.chunk.length) {
        const { cb } = held;
        held = null;
        cb();
      }
    }
  };

  const duplex = new Duplex({
    // Like a net.Socket without allowHalfOpen: the peer's end closes this side too, so ssh2 sees `close`.
    allowHalfOpen: false,
    read() {
      if (unconsumed === 0) return;
      const n = unconsumed;
      unconsumed = 0;
      consume(n);
    },

    write(chunk: Buffer, _encoding, cb: Callback) {
      if (portClosed) return cb(linkError('PORT_CLOSED', 'The link port closed'));
      if (chunk.length === 0) return cb();
      held = { chunk, offset: 0, cb };
      pump();
    },

    final(cb: Callback) {
      if (!endSent) {
        endSent = true;
        post({ t: 'end' });
      }
      cb();
    },

    destroy(err: (Error & { code?: unknown }) | null, cb: Callback) {
      if (held) {
        const pending = held.cb;
        held = null;
        pending(err ?? linkError('ERR_STREAM_DESTROYED', 'The link stream was destroyed'));
      }
      if (err) post({ t: 'error', code: typeof err.code === 'string' ? err.code : 'ERR' });
      else if (!endSent) post({ t: 'end' });
      endSent = true;
      if (!portClosed) {
        portClosed = true;
        port.close();
      }
      cb(err);
    },
  });

  const onData = (b: Uint8Array) => {
    if (peerEnded) return;
    if (!(b instanceof Uint8Array) || b.length > LINK_CHUNK_BYTES) {
      duplex.destroy(linkError('LINK_PROTOCOL', 'The peer sent a malformed data frame'));
      return;
    }
    try {
      receiveWindow.received(b.length);
    } catch (err) {
      duplex.destroy(err as Error);
      return;
    }
    const accepted = duplex.push(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
    if (accepted) consume(b.length);
    else unconsumed += b.length;
  };

  port.on('message', ({ data: frame }) => {
    if (portClosed || duplex.destroyed) return;
    switch (frame?.t) {
      case 'data':
        onData(frame.b);
        return;
      case 'credit':
        if (!Number.isSafeInteger(frame.n) || frame.n <= 0) {
          duplex.destroy(linkError('LINK_PROTOCOL', 'The peer sent a malformed credit frame'));
          return;
        }
        sendWindow.grant(frame.n);
        pump();
        return;
      case 'end':
        if (peerEnded) return;
        peerEnded = true;
        duplex.push(null);
        return;
      case 'error':
        duplex.destroy(
          linkError(typeof frame.code === 'string' ? frame.code : 'ERR', 'The link peer failed')
        );
        return;
      default:
        duplex.destroy(linkError('LINK_PROTOCOL', 'The peer sent an unknown frame'));
    }
  });

  port.on('close', () => {
    if (portClosed) return;
    portClosed = true;
    if (duplex.destroyed) return;
    // After the peer's end, a close only loses bytes we still mean to send. Otherwise the duplex
    // closes itself once the reader has taken the last bytes (allowHalfOpen is false).
    if (!peerEnded || held) duplex.destroy(linkError('PORT_CLOSED', 'The link port closed'));
  });

  port.start();
  return duplex;
}
