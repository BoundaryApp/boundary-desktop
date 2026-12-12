/**
 * A stand-in for NEAR's model side of E2EE v4, for tests: opens a request envelope with the
 * model's secret key and seals replies the way the proxy does. Built from NEAR's spec and checked
 * against NEAR's published vectors in nearCrypto.test.ts.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  CHAT_PATH,
  FRAME_RESPONSE,
  FRAME_STREAM_ABORT,
  FRAME_STREAM_END,
  FRAME_STREAM_EVENT,
  REQUEST_MIN_BLOCK,
  REQUEST_VERSION,
  paddedFrameLen,
  requestAad,
  responseAad,
  responseFrame,
  responseKey,
  sharedSecret,
  type FrameKind,
  type ReplyContext,
} from '../nearCrypto';

export interface ModelKeys {
  publicKeyHex: string;
  /** Ed25519 seed. */
  seed: Uint8Array;
}

export function newModelKeys(seed: Uint8Array = ed25519.utils.randomSecretKey()): ModelKeys {
  return { publicKeyHex: bytesToHex(ed25519.getPublicKey(seed)), seed };
}

export interface OpenedRequest extends ReplyContext {
  inner: Record<string, unknown>;
  innerBytes: Uint8Array;
  unixSecs: number;
}

/** Opens `encrypted_request` as the proxy does; throws on a bad tag, frame or padding. */
export function openRequest(
  encryptedHex: string,
  model: ModelKeys,
  outer: { clientPubHex: string; model: string; stream: boolean }
): OpenedRequest {
  const wire = hexToBytes(encryptedHex);
  const eph = wire.subarray(0, 32);
  const nonce = wire.subarray(32, 56);
  const ct = wire.subarray(56);
  const shared = sharedSecret(ed25519.utils.toMontgomerySecret(model.seed), eph);
  const key = hkdf(sha256, shared, undefined, utf8ToBytes('ed25519_encryption'), 32);
  const clientPub = hexToBytes(outer.clientPubHex);
  const frame = xchacha20poly1305(key, nonce, requestAad(clientPub, CHAT_PATH, outer.model, outer.stream)).decrypt(ct);
  if (frame[0] !== REQUEST_VERSION) throw new Error('request frame version');
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const unixSecs = Number(view.getBigUint64(1));
  const requestNonce = frame.slice(9, 25);
  const len = view.getUint32(25);
  const end = 29 + len;
  if (len === 0 || end > frame.length || frame.length !== paddedFrameLen(end, REQUEST_MIN_BLOCK)) throw new Error('request frame length');
  if (frame.subarray(end).some((b) => b !== 0)) throw new Error('request frame padding');
  const innerBytes = frame.slice(29, end);
  const inner = JSON.parse(new TextDecoder().decode(innerBytes)) as Record<string, unknown>;
  return { inner, innerBytes, unixSecs, shared, requestNonce, clientPub, stream: outer.stream };
}

/** Seals reply frames for one request, as the model's proxy does. */
export class ReplySealer {
  seq = 0;
  readonly salt: Uint8Array;

  constructor(
    private readonly ctx: ReplyContext,
    salt: Uint8Array = randomBytes(16)
  ) {
    this.salt = salt;
  }

  /** One blob: `salt || nonce || ciphertext+tag`. `override` bends one input, to build a bad frame. */
  blob(
    payload: Uint8Array,
    frame: { kind: FrameKind; seq: number; final: boolean },
    override: { salt?: Uint8Array; nonce?: Uint8Array; rawFrame?: Uint8Array } = {}
  ): string {
    const salt = override.salt ?? this.salt;
    const key = responseKey(this.ctx.shared, salt, this.ctx.clientPub, this.ctx.requestNonce);
    const aad = responseAad({ clientPub: this.ctx.clientPub, requestNonce: this.ctx.requestNonce, salt, path: CHAT_PATH, stream: this.ctx.stream, ...frame });
    const nonce = override.nonce ?? randomBytes(24);
    const ct = xchacha20poly1305(key, nonce, aad).encrypt(override.rawFrame ?? responseFrame(payload));
    return bytesToHex(concatBytes(salt, nonce, ct));
  }

  json(value: unknown): Uint8Array {
    return utf8ToBytes(JSON.stringify(value));
  }

  /** A non-streamed reply body: the metadata NEAR leaves outside, and the sealed completion. */
  response(completion: Record<string, unknown>, outer: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: completion.id,
      object: completion.object,
      created: completion.created,
      model: completion.model,
      usage: completion.usage,
      ...outer,
      encrypted_response: this.blob(this.json(completion), { kind: FRAME_RESPONSE, seq: 0, final: true }),
    };
  }

  /** The data of the next stream event. */
  event(chunk: Record<string, unknown>, outer: Record<string, unknown> = {}): string {
    const encrypted = this.blob(this.json(chunk), { kind: FRAME_STREAM_EVENT, seq: this.seq, final: false });
    this.seq += 1;
    return JSON.stringify({ id: chunk.id, object: chunk.object, ...outer, encrypted_event: encrypted });
  }

  /** The data of the end frame, counting the events sent unless `count` says otherwise. */
  end(count: number = this.seq): string {
    return JSON.stringify({ encrypted_end: this.blob(this.json({ chunk_count: count }), { kind: FRAME_STREAM_END, seq: this.seq, final: true }) });
  }

  /** The data of an abort frame. */
  abort(error: Record<string, unknown> = { message: 'Upstream request failed', type: 'upstream_error', code: 502 }): string {
    return JSON.stringify({
      encrypted_abort: this.blob(this.json({ chunk_count: this.seq, error }), { kind: FRAME_STREAM_ABORT, seq: this.seq, final: true }),
    });
  }
}
