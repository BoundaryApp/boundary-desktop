/** Messages between main and the link process for reaching a stack host over HyperDHT. */
import { isRecord } from './utils';

/** Largest `data` frame either side posts. */
export const LINK_CHUNK_BYTES = 64 * 1024;
/** Bytes each side may send before the other grants more. Both sides start with this much. */
export const LINK_WINDOW_BYTES = 1024 * 1024;
/** How long opening a link to a listener may take before it fails. */
export const LINK_CONNECT_TIMEOUT_MS = 30_000;

/** One message on the port between main and the link process, in either direction. */
export type LinkFrame =
  /** Stream bytes, at most LINK_CHUNK_BYTES. */
  | { t: 'data'; b: Uint8Array }
  /** The receiver may now take n more bytes. */
  | { t: 'credit'; n: number }
  /** No more data from this side. */
  | { t: 'end' }
  /** This side failed; the other side destroys with the code. */
  | { t: 'error'; code: string };

/** Reads a message from the port as a frame, or null when it isn't a valid one. */
export function parseLinkFrame(value: unknown): LinkFrame | null {
  if (!isRecord(value)) return null;
  switch (value.t) {
    case 'data':
      return value.b instanceof Uint8Array && value.b.length <= LINK_CHUNK_BYTES ? { t: 'data', b: value.b } : null;
    case 'credit':
      return typeof value.n === 'number' && Number.isSafeInteger(value.n) && value.n > 0 ? { t: 'credit', n: value.n } : null;
    case 'end':
      return { t: 'end' };
    case 'error':
      return { t: 'error', code: typeof value.code === 'string' ? value.code : 'ERR' };
    default:
      return null;
  }
}

/** What both ends of a `MessageChannelMain` and the test fake share. */
export interface LinkPort {
  postMessage(frame: LinkFrame): void;
  on(event: 'message', fn: (e: { data: LinkFrame }) => void): void;
  on(event: 'close', fn: () => void): void;
  start(): void;
  close(): void;
}

/** The sending side's credit: bytes it may still post before the receiver grants more. */
export class CreditWindow {
  private credit: number;

  constructor(initial = LINK_WINDOW_BYTES) {
    this.credit = initial;
  }

  get available(): number {
    return this.credit;
  }

  /** Takes up to n bytes of credit and returns how many the sender may send now. */
  take(n: number): number {
    const granted = Math.max(0, Math.min(n, this.credit));
    this.credit -= granted;
    return granted;
  }

  grant(n: number): void {
    this.credit += n;
  }
}

/** Thrown by ReceiveWindow when the peer sent more than it was granted. */
export class LinkOverrunError extends Error {
  readonly code = 'LINK_OVERRUN';
  constructor() {
    super('The peer sent more bytes than it had credit for');
    this.name = 'LinkOverrunError';
  }
}

/**
 * The receiving side's view of the peer's credit. Bytes count against the peer's allowance when
 * they arrive and earn credit back once the reader has consumed them. Credit goes back in
 * batches of at least half the window, so a steady stream costs one credit frame per 512 KiB.
 */
export class ReceiveWindow {
  private allowance: number;
  private owed = 0;

  constructor(private readonly window = LINK_WINDOW_BYTES) {
    this.allowance = window;
  }

  /** Counts n arrived bytes. Throws LinkOverrunError when the peer had no credit for them. */
  received(n: number): void {
    if (n > this.allowance) throw new LinkOverrunError();
    this.allowance -= n;
  }

  /** Counts n consumed bytes and returns the credit to send now: 0 until half a window is owed. */
  consumed(n: number): number {
    this.owed += n;
    if (this.owed < this.window / 2) return 0;
    const credit = this.owed;
    this.owed = 0;
    this.allowance += credit;
    return credit;
  }
}

/** Main to the link process. The port for `stack-link-open` rides as `ports[0]`. */
export type MainToLink =
  | { type: 'stack-link-open'; id: number; listenerKey: string; seed: string }
  | { type: 'stack-link-close'; id: number }
  | { type: 'stack-link-stop' };

/** The link process to main. */
export type LinkToMain =
  | { type: 'stack-link-opened'; id: number; ms: number }
  | { type: 'stack-link-failed'; id: number; code: string; ms: number }
  | { type: 'stack-link-closed'; id: number; sent: number; received: number }
  | { type: 'stack-link-ready'; addonsMissing: string[] };
