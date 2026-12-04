import type { EventEmitter } from 'node:events';
import type HyperDHT from 'hyperdht';

/** The encrypted stream HyperDHT hands out; reads and writes bytes like a socket. */
export interface ListenerStream extends EventEmitter {
  readonly destroyed: boolean;
  write(b: Uint8Array): boolean;
  end(): void;
  destroy(err?: Error): void;
  pause(): void;
  resume(): void;
}

/** A DHT error code (`PEER_NOT_FOUND`, `PEER_CONNECTION_FAILED`, ...), or `TIMEOUT`. */
export class LinkConnectError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.name = 'LinkConnectError';
    this.code = code;
  }
}

/**
 * Opens a stream to a listener on the DHT. Resolves when the socket opens; on `timeoutMs` it
 * destroys the socket and rejects with code `TIMEOUT`. Any other failure keeps the code
 * HyperDHT reports. On success the caller owns the stream and must attach its own `error`
 * listener before yielding, or a later stream error is thrown as unhandled.
 */
export function openListenerStream(
  dht: HyperDHT,
  listenerKey: Buffer,
  keyPair: { publicKey: Buffer; secretKey: Buffer },
  timeoutMs: number
): Promise<ListenerStream> {
  return new Promise((resolve, reject) => {
    const socket = dht.connect(listenerKey, { keyPair }) as unknown as ListenerStream;
    let settled = false;
    const timer = setTimeout(() => {
      finish(new LinkConnectError('TIMEOUT'));
      socket.destroy();
    }, timeoutMs);
    const onOpen = () => finish(null);
    const onError = (err: Error & { code?: string }) => finish(new LinkConnectError(err.code ?? 'UNKNOWN', err.message));
    const onClose = () => finish(new LinkConnectError('CLOSED'));
    function finish(error: LinkConnectError | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('open', onOpen);
      socket.off('close', onClose);
      // A later error on a stream the caller owns is the caller's to handle; keep one listener
      // so a failure after a timeout destroy doesn't throw as unhandled.
      if (error) socket.on('error', () => {});
      socket.off('error', onError);
      if (error) reject(error);
      else resolve(socket);
    }
    socket.on('open', onOpen);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}
