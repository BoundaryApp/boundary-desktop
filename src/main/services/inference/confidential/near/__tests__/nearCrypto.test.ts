import { readFileSync } from 'node:fs';
import path from 'node:path';
import { x25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { UnsupportedContent } from '../../adapterKit';
import {
  CHAT_PATH,
  FRAME_RESPONSE,
  FRAME_STREAM_END,
  FRAME_STREAM_EVENT,
  encryptRequestV4,
  innerRequest,
  nearHeaders,
  newClientKeys,
  openResponse,
  padmeLen,
  paddedFrameLen,
  requestAad,
  requestFrame,
  responseAad,
  responseKey,
  sealToModel,
  sharedSecret,
  streamOpener,
  type FrameKind,
  type ReplyContext,
} from '../nearCrypto';
import { newModelKeys, openRequest, ReplySealer } from './nearResponder';

/** NEAR's published v4 vectors (MIT, see fixtures/e2ee-v4.LICENSE). Only the Ed25519 suite applies. */
const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures', 'e2ee-v4.json'), 'utf8')) as {
  padme_cases: Array<{ input: number; padme: number; req_padded: number; resp_padded: number }>;
  non_contributory_x25519_pub_hex: string;
  suites: { ed25519: Suite };
};

interface FrameVector {
  frame_kind: FrameKind;
  chunk_seq: number;
  is_final: boolean;
  aad_hex: string;
  plaintext: Record<string, unknown>;
  ciphertext_hex: string;
}

interface Suite {
  suite_id: number;
  model_private_key_hex: string;
  model_public_key_hex: string;
  client_public_key_header_hex: string;
  canonical_reply_public_key_hex: string;
  endpoint_path: string;
  model: string;
  unix_secs: number;
  request_nonce_hex: string;
  response_salt_hex: string;
  request: { stream: boolean; inner_json: Record<string, unknown>; aad_hex: string; shared_secret_hex: string; ciphertext_hex: string };
  json_response: FrameVector & { response_key_hex: string };
  stream_request: { stream: boolean; inner_json: Record<string, unknown>; aad_hex: string; shared_secret_hex: string; ciphertext_hex: string };
  sse: { response_key_hex: string; events: FrameVector[]; end: FrameVector; abort: FrameVector };
}

const ED = fixture.suites.ed25519;
const NOW_MS = Date.parse('2026-12-05T12:00:00Z');

function vectorContext(stream: boolean): ReplyContext {
  const request = stream ? ED.stream_request : ED.request;
  return {
    shared: hexToBytes(request.shared_secret_hex),
    requestNonce: hexToBytes(ED.request_nonce_hex),
    clientPub: hexToBytes(ED.client_public_key_header_hex),
    stream,
  };
}

const sseData = (blobKey: string, vector: FrameVector): { event: null; data: string } => ({
  event: null,
  data: JSON.stringify({ [blobKey]: vector.ciphertext_hex }),
});

describe('NEAR E2EE v4 vectors (Ed25519)', () => {
  const model = newModelKeys(hexToBytes(ED.model_private_key_hex));
  const clientPub = hexToBytes(ED.client_public_key_header_hex);

  it('matches every Padme case', () => {
    for (const c of fixture.padme_cases) {
      expect(padmeLen(c.input), String(c.input)).toBe(c.padme);
      expect(paddedFrameLen(c.input, 256), String(c.input)).toBe(c.req_padded);
      expect(paddedFrameLen(c.input, 64), String(c.input)).toBe(c.resp_padded);
    }
  });

  it('derives the model key from its seed and uses the client key as the canonical reply key', () => {
    expect(ED.suite_id).toBe(2);
    expect(model.publicKeyHex).toBe(ED.model_public_key_hex);
    expect(ED.canonical_reply_public_key_hex).toBe(ED.client_public_key_header_hex);
  });

  for (const stream of [false, true]) {
    const request = stream ? ED.stream_request : ED.request;
    // NEAR made the vectors with ephemeral keys of 0x66 and 0x67 repeated; the AEAD nonce is in the wire.
    const ephemeralSecret = new Uint8Array(32).fill(stream ? 0x67 : 0x66);

    it(`builds the request AAD and seals the request byte for byte (stream=${stream})`, () => {
      const aad = requestAad(clientPub, ED.endpoint_path, ED.model, stream);
      expect(bytesToHex(aad)).toBe(request.aad_hex);
      expect(CHAT_PATH).toBe(ED.endpoint_path);

      const opened = openRequest(request.ciphertext_hex, model, { clientPubHex: ED.client_public_key_header_hex, model: ED.model, stream });
      expect(bytesToHex(opened.shared)).toBe(request.shared_secret_hex);
      expect(opened.unixSecs).toBe(ED.unix_secs);
      expect(bytesToHex(opened.requestNonce)).toBe(ED.request_nonce_hex);
      expect(opened.inner).toEqual(request.inner_json);

      const frame = requestFrame(ED.unix_secs, hexToBytes(ED.request_nonce_hex), opened.innerBytes);
      const nonce = hexToBytes(request.ciphertext_hex).subarray(32, 56);
      const sealed = sealToModel(frame, ED.model_public_key_hex, aad, { ephemeralSecret, nonce });
      expect(bytesToHex(sealed.wire)).toBe(request.ciphertext_hex);
      expect(bytesToHex(sealed.shared)).toBe(request.shared_secret_hex);
    });
  }

  it('derives the reply keys and AAD', () => {
    const salt = hexToBytes(ED.response_salt_hex);
    const nonce = hexToBytes(ED.request_nonce_hex);
    expect(bytesToHex(responseKey(hexToBytes(ED.request.shared_secret_hex), salt, clientPub, nonce))).toBe(ED.json_response.response_key_hex);
    expect(bytesToHex(responseKey(hexToBytes(ED.stream_request.shared_secret_hex), salt, clientPub, nonce))).toBe(ED.sse.response_key_hex);
    const aad = (v: FrameVector, stream: boolean): string =>
      bytesToHex(responseAad({ clientPub, requestNonce: nonce, salt, path: ED.endpoint_path, stream, kind: v.frame_kind, seq: v.chunk_seq, final: v.is_final }));
    expect(aad(ED.json_response, false)).toBe(ED.json_response.aad_hex);
    for (const v of [...ED.sse.events, ED.sse.end, ED.sse.abort]) expect(aad(v, true)).toBe(v.aad_hex);
  });

  it('opens the JSON response', () => {
    const outer = { id: ED.json_response.plaintext.id, object: 'chat.completion', encrypted_response: ED.json_response.ciphertext_hex };
    expect(openResponse(outer, vectorContext(false))).toEqual(ED.json_response.plaintext);
  });

  it('opens the SSE events and end', () => {
    const opener = streamOpener(vectorContext(true));
    for (const v of ED.sse.events) expect(JSON.parse(opener.mapEvent(sseData('encrypted_event', v)) as string)).toEqual(v.plaintext);
    expect(opener.outcome).toBe('open');
    expect(opener.mapEvent(sseData('encrypted_end', ED.sse.end))).toBe('[DONE]');
    expect(opener.outcome).toBe('ended');
  });

  it('reports a verified abort as its own outcome', () => {
    const opener = streamOpener(vectorContext(true));
    opener.mapEvent(sseData('encrypted_event', ED.sse.events[0]));
    expect(opener.mapEvent(sseData('encrypted_abort', ED.sse.abort))).toBe('fail');
    expect(opener.outcome).toBe('aborted');
  });

  it('refuses a non-contributory peer key', () => {
    const zero = hexToBytes(fixture.non_contributory_x25519_pub_hex);
    expect(() => sharedSecret(x25519.utils.randomSecretKey(), zero)).toThrow('NEAR key exchange gave no shared secret');
    const wire = fixture.non_contributory_x25519_pub_hex + '01'.repeat(24) + '02'.repeat(16);
    expect(() => openRequest(wire, model, { clientPubHex: ED.client_public_key_header_hex, model: ED.model, stream: false })).toThrow();
    // The Ed25519 identity point maps to a low-order X25519 key.
    const identity = `01${'00'.repeat(31)}`;
    expect(() => encryptRequestV4({ model: 'm', messages: [] }, identity, newClientKeys(), { nowMs: NOW_MS })).toThrow();
  });
});

/** A request through the v4 envelope and opened by the stand-in model. */
function roundTrip(body: Record<string, unknown>) {
  const model = newModelKeys();
  const client = newClientKeys();
  const { envelope, context } = encryptRequestV4(body, model.publicKeyHex, client, { nowMs: NOW_MS });
  const opened = openRequest(envelope.encrypted_request, model, { clientPubHex: client.publicKeyHex, model: envelope.model, stream: envelope.stream });
  return { model, client, envelope, context, opened, sealer: new ReplySealer(opened) };
}

const chunk = (content: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'chatcmpl-s',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
  ...extra,
});
const data = (d: string): { event: null; data: string } => ({ event: null, data: d });

describe('encryptRequestV4', () => {
  it('sends only model, stream and the sealed request, and matches the inner stream flag to the outer one', () => {
    for (const stream of [true, false, undefined]) {
      const { envelope, opened } = roundTrip({ model: 'z-ai/glm-5.3-flash', messages: [{ role: 'user', content: 'Hello there' }], ...(stream === undefined ? {} : { stream }) });
      expect(Object.keys(envelope).sort()).toEqual(['encrypted_request', 'model', 'stream']);
      expect(envelope.model).toBe('z-ai/glm-5.3-flash');
      expect(envelope.stream).toBe(stream === true);
      expect(opened.inner.stream).toBe(stream === true);
      expect(opened.inner.messages).toEqual([{ role: 'user', content: 'Hello there' }]);
      expect(opened.unixSecs).toBe(NOW_MS / 1000);
      expect(JSON.stringify(envelope)).not.toContain('Hello');
    }
  });

  it('uses a fresh request nonce and ephemeral key each time', () => {
    const model = newModelKeys();
    const client = newClientKeys();
    const a = encryptRequestV4({ model: 'm', messages: [] }, model.publicKeyHex, client, { nowMs: NOW_MS });
    const b = encryptRequestV4({ model: 'm', messages: [] }, model.publicKeyHex, client, { nowMs: NOW_MS });
    expect(bytesToHex(a.context.requestNonce)).not.toBe(bytesToHex(b.context.requestNonce));
    expect(a.envelope.encrypted_request.slice(0, 64)).not.toBe(b.envelope.encrypted_request.slice(0, 64));
  });

  it('pads the request to a Padme bucket', () => {
    const { envelope } = roundTrip({ model: 'm', messages: [{ role: 'user', content: 'x'.repeat(300) }] });
    const frameLen = envelope.encrypted_request.length / 2 - 32 - 24 - 16;
    expect(frameLen % 256).toBe(0);
  });

  it('refuses content Boundary won’t send and sends nothing for it', () => {
    const model = newModelKeys();
    const image = { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:,' } }] }] };
    expect(() => encryptRequestV4(image, model.publicKeyHex, newClientKeys(), { nowMs: NOW_MS })).toThrow(UnsupportedContent);
  });
});

describe('openResponse', () => {
  const completion = {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Paris', reasoning_content: 'why' }, finish_reason: 'stop', logprobs: { content: [] as unknown[] } }],
    usage: { prompt_tokens: 3, completion_tokens: 1 },
  };

  it('builds the reply from the sealed object alone, reduced to the fields Boundary passes on', () => {
    const { context, sealer } = roundTrip({ model: 'm', messages: [] });
    const outer = sealer.response(completion, { usage: { prompt_tokens: 999 }, model: 'other' });
    expect(openResponse(outer, context)).toEqual({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Paris', reasoning_content: 'why' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    });
  });

  it('refuses a reply that doesn’t check out', () => {
    const { context, sealer, opened } = roundTrip({ model: 'm', messages: [] });
    const good = sealer.response(completion);
    const flipped = (good.encrypted_response as string).slice(0, -2) + ((good.encrypted_response as string).endsWith('00') ? '01' : '00');
    const bad: Array<Record<string, unknown>> = [
      { ...good, encrypted_response: flipped },
      { ...good, choices: [] },
      { ...good, error: { message: 'plain' } },
      { ...good, id: 'chatcmpl-other' },
      { ...good, created: 'yesterday' },
      { id: 'chatcmpl-1', choices: completion.choices },
      { ...good, encrypted_response: sealer.blob(sealer.json(completion), { kind: FRAME_STREAM_EVENT, seq: 0, final: true }) },
      { ...good, encrypted_response: sealer.blob(sealer.json(completion), { kind: FRAME_RESPONSE, seq: 1, final: true }) },
      { ...good, encrypted_response: sealer.blob(sealer.json(completion), { kind: FRAME_RESPONSE, seq: 0, final: false }) },
      { ...good, encrypted_response: sealer.blob(sealer.json([completion]), { kind: FRAME_RESPONSE, seq: 0, final: true }) },
    ];
    for (const outer of bad) expect(() => openResponse(outer, context)).toThrow('NEAR reply failed its E2EE v4 check');
    // Sealed for another request: same keys, another nonce.
    const other = new ReplySealer({ ...opened, requestNonce: new Uint8Array(16) });
    expect(() => openResponse(other.response(completion), context)).toThrow();
  });

  it('refuses non-zero padding and a non-canonical length', () => {
    const { context, sealer } = roundTrip({ model: 'm', messages: [] });
    const json = sealer.json(completion);
    const frame = (size: number, padByte = 0): Uint8Array => {
      const out = new Uint8Array(size);
      new DataView(out.buffer).setUint32(0, json.length);
      out.set(json, 4);
      out.fill(padByte, 4 + json.length);
      return out;
    };
    const seal = (rawFrame: Uint8Array): Record<string, unknown> => ({
      encrypted_response: sealer.blob(json, { kind: FRAME_RESPONSE, seq: 0, final: true }, { rawFrame }),
    });
    const canonical = paddedFrameLen(4 + json.length, 64);
    expect(canonical).toBeGreaterThan(4 + json.length);
    expect(() => openResponse(seal(frame(canonical)), context)).not.toThrow();
    for (const rawFrame of [frame(canonical, 1), frame(canonical + 64), frame(4 + json.length)]) {
      expect(() => openResponse(seal(rawFrame), context)).toThrow('NEAR reply failed its E2EE v4 check');
    }
  });
});

describe('streamOpener', () => {
  function opened(): { opener: ReturnType<typeof streamOpener>; sealer: ReplySealer } {
    const { context, sealer } = roundTrip({ model: 'm', messages: [], stream: true });
    return { opener: streamOpener(context), sealer };
  }

  it('passes each event on as a plain chunk and ends at a verified end', () => {
    const { opener, sealer } = opened();
    expect(JSON.parse(opener.mapEvent(data(sealer.event(chunk('Hel', { logprobs: 'x' })))) as string)).toEqual(chunk('Hel'));
    expect(JSON.parse(opener.mapEvent(data(sealer.event(chunk('lo')))) as string)).toEqual(chunk('lo'));
    expect(opener.mapEvent({ event: 'ping', data: '' })).toBeNull();
    expect(opener.mapEvent(data(sealer.end()))).toBe('[DONE]');
    expect(opener.outcome).toBe('ended');
    // Nothing after the end is read.
    expect(opener.mapEvent(data(sealer.event(chunk('late'))))).toBe('fail');
    expect(opener.outcome).toBe('ended');
  });

  it('accepts an end with no events', () => {
    const { opener, sealer } = opened();
    expect(opener.mapEvent(data(sealer.end()))).toBe('[DONE]');
  });

  /** Each case gets a fresh stream with one good event already read. */
  const failures: Array<[string, (s: ReplySealer) => { event: string | null; data: string }]> = [
    ['a plain chunk', () => data(JSON.stringify(chunk('plain text leak')))],
    ['a plain error event', () => ({ event: 'error', data: '{"error":{"message":"x"}}' })],
    ['an error field next to a sealed event', (s) => data(JSON.stringify({ ...JSON.parse(s.event(chunk('a'))), error: { message: 'x' } }))],
    ['an unknown outer field', (s) => data(JSON.stringify({ ...JSON.parse(s.event(chunk('a'))), choices: [] }))],
    ['two sealed fields', (s) => data(JSON.stringify({ ...JSON.parse(s.event(chunk('a'))), encrypted_end: 'ab' }))],
    ['an empty data line', () => data('')],
    ['data that isn’t JSON', () => data('[DONE')],
    ['a bad tag', (s) => {
      const event = JSON.parse(s.event(chunk('a'))) as { encrypted_event: string };
      const hex = event.encrypted_event;
      return data(JSON.stringify({ encrypted_event: hex.slice(0, -2) + (hex.endsWith('00') ? '01' : '00') }));
    }],
    ['a skipped sequence number', (s) => {
      s.seq += 1;
      return data(s.event(chunk('a')));
    }],
    ['a repeated sequence number', (s) => {
      s.seq -= 1;
      return data(s.event(chunk('a')));
    }],
    ['a salt change', (s) => data(JSON.stringify({ encrypted_event: s.blob(s.json(chunk('a')), { kind: FRAME_STREAM_EVENT, seq: s.seq, final: false }, { salt: new Uint8Array(16).fill(9) }) }))],
    ['an event sealed as another kind', (s) => data(JSON.stringify({ encrypted_event: s.blob(s.json(chunk('a')), { kind: FRAME_STREAM_END, seq: s.seq, final: false }) }))],
    ['an event marked final', (s) => data(JSON.stringify({ encrypted_event: s.blob(s.json(chunk('a')), { kind: FRAME_STREAM_EVENT, seq: s.seq, final: true }) }))],
    ['an event whose id changes', (s) => data(s.event(chunk('a', { id: 'chatcmpl-other' })))],
    ['an outer id that differs from the sealed one', (s) => data(s.event(chunk('a'), { id: 'chatcmpl-other' }))],
    ['an end with the wrong count', (s) => data(s.end(s.seq + 1))],
    ['an end with extra fields', (s) => data(JSON.stringify({ encrypted_end: s.blob(s.json({ chunk_count: s.seq, more: 1 }), { kind: FRAME_STREAM_END, seq: s.seq, final: true }) }))],
    ['an end with a non-integer count', (s) => data(JSON.stringify({ encrypted_end: s.blob(utf8ToBytes(`{"chunk_count":${s.seq}.0}`), { kind: FRAME_STREAM_END, seq: s.seq, final: true }) }))],
    ['an end sealed as an event', (s) => data(JSON.stringify({ encrypted_end: s.blob(s.json({ chunk_count: s.seq }), { kind: FRAME_STREAM_EVENT, seq: s.seq, final: true }) }))],
    ['an abort without an error object', (s) => data(JSON.stringify({ encrypted_abort: s.blob(s.json({ chunk_count: s.seq, error: 'x' }), { kind: 4, seq: s.seq, final: true }) }))],
    ['an abort with the wrong count', (s) => {
      s.seq += 1;
      const abort = s.abort();
      return data(abort);
    }],
  ];

  for (const [name, build] of failures) {
    it(`fails the stream on ${name}`, () => {
      const { opener, sealer } = opened();
      expect(opener.mapEvent(data(sealer.event(chunk('first'))))).not.toBe('fail');
      expect(opener.mapEvent(build(sealer))).toBe('fail');
      expect(opener.outcome).toBe('failed');
      // A failed stream stays failed, even if a valid end follows.
      expect(opener.mapEvent(data(sealer.end()))).toBe('fail');
      expect(opener.outcome).toBe('failed');
    });
  }

  it('reports a verified abort, which carries no output', () => {
    const { opener, sealer } = opened();
    opener.mapEvent(data(sealer.event(chunk('first'))));
    expect(opener.mapEvent(data(sealer.abort()))).toBe('fail');
    expect(opener.outcome).toBe('aborted');
  });
});

describe('innerRequest', () => {
  it('keeps tool history and replaces tool call ids', () => {
    const schema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
    const body = {
      model: 'z-ai/glm-5.3-flash',
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Weather in Oslo?', name: 'kit' },
        { role: 'assistant', content: null as string | null, refusal: 'no', tool_calls: [{ id: 'toolu_01X', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } }] },
        { role: 'tool', tool_call_id: 'toolu_01X', content: '{"temp":4}' },
      ],
      tools: [{ type: 'function', function: { name: 'get_weather', description: 'Weather by city', parameters: schema } }],
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
    };
    const original = structuredClone(body);
    const { opened, envelope } = roundTrip(body);
    expect(body).toEqual(original);
    expect(opened.inner).toEqual({
      model: 'z-ai/glm-5.3-flash',
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Weather in Oslo?', name: 'kit' },
        { role: 'assistant', content: null, refusal: 'no', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: '{"temp":4}' },
      ],
      tools: [{ type: 'function', function: { name: 'get_weather', description: 'Weather by city', parameters: schema } }],
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
    });
    expect(JSON.stringify(envelope)).not.toMatch(/Oslo|get_weather|toolu/);
  });

  it('keeps a listed string tool_choice and drops any other', () => {
    expect(innerRequest({ model: 'm', messages: [], tool_choice: 'auto' }).tool_choice).toBe('auto');
    expect(innerRequest({ model: 'm', messages: [], tool_choice: 'secret' })).not.toHaveProperty('tool_choice');
  });

  it('joins text parts and refuses an image part', () => {
    const out = innerRequest({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] }] }) as {
      messages: Array<{ content: unknown }>;
    };
    expect(out.messages[0].content).toBe('first\n\nsecond');
    const withImage = { model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] };
    expect(() => innerRequest(withImage)).toThrow(UnsupportedContent);
  });

  it('refuses content shapes it doesn’t pass on', () => {
    const fn = { name: 'get_weather', arguments: '{}' };
    const bodies: Array<Record<string, unknown>> = [
      { messages: [{ role: 'user', content: { text: 'an object' } }] },
      { messages: [{ role: 'user', content: 42 }] },
      { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'custom', custom: { name: 'x', input: 'secret' } }] }] },
      { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: fn }] }] },
      { messages: [{ role: 'assistant', content: null, tool_calls: { id: 'c1' } }] },
      { messages: ['plain string message'] },
      { messages: [], tools: [{ type: 'custom', custom: { name: 'x', description: 'secret' } }] },
      { messages: [], tool_choice: { type: 'allowed_tools', allowed_tools: { tools: [{ type: 'function', function: { name: 'x' } }] } } },
      { messages: [{ role: 'user', content: 'hi', name: 42 }] },
      { messages: [{ role: 'assistant', content: null, refusal: { text: 'secret' } }] },
      { messages: [{ role: 'tool', content: 'x', tool_call_id: 7 }] },
      { messages: [{ content: 'no role' }] },
      { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 1, arguments: '{}' } }] }] },
      { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: { city: 'Oslo' } } }] }] },
      { messages: { role: 'user', content: 'not a list' } },
      { messages: [], tools: { type: 'function', function: { name: 'x' } } },
      { messages: [], tools: [{ type: 'function', function: { name: 'x', description: ['secret'] } }] },
      { messages: [], functions: [{ name: 'x', description: 'secret' }] },
      { messages: [], prediction: { type: 'content', content: 'secret' } },
      { messages: [], stop: ['secret'] },
      { messages: [], stop: 'secret' },
      { messages: [], response_format: { type: 'json_schema', json_schema: 'secret' } },
      { messages: [], response_format: { type: 'grammar', grammar: 'secret' } },
      { messages: [], response_format: 'json_object' },
      { messages: [], model: 42 },
    ];
    for (const body of bodies) expect(() => innerRequest({ model: 'm', ...body }), JSON.stringify(body)).toThrow(UnsupportedContent);
    const allowed = innerRequest({ model: 'm', messages: [{ role: 'assistant', content: 'ok', function_call: null, audio: null }], functions: null, prediction: null, stop: null, response_format: null });
    expect(allowed).toEqual({ model: 'm', messages: [{ role: 'assistant', content: 'ok' }] });
    expect(innerRequest({ model: 'm', messages: [], response_format: { type: 'text' } }).response_format).toEqual({ type: 'text' });
  });

  it('asks for json_object in place of a json_schema and seals no schema text', () => {
    const out = innerRequest({
      model: 'm',
      messages: [],
      response_format: { type: 'json_schema', json_schema: { name: 'secret_name', strict: true, schema: { type: 'object', properties: { title: { type: 'string', description: 'secret' } } } } },
    });
    expect(out).toEqual({ model: 'm', messages: [], response_format: { type: 'json_object' } });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('drops replayed reasoning, Hermes tool call keys and message fields outside the allowlist', () => {
    const body = {
      model: 'google/gemma-3-27b-it',
      messages: [
        { role: 'user', content: 'hi', metadata: { note: 'secret' }, finish_reason: 'stop' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'REASONINGMARKER one',
          reasoning: 'REASONINGMARKER two',
          reasoning_details: [{ type: 'reasoning.text', text: 'REASONINGMARKER three' }],
          function_call: { name: 'secret_fn', arguments: '{}' },
          tool_calls: [
            {
              id: 'call_a1b2c3d4e5f6',
              call_id: 'call_a1b2c3d4e5f6',
              response_item_id: 'fc_a1b2c3d4e5f6',
              type: 'function',
              extra_content: { google: { thought_signature: 'SIGNATURE' } },
              function: { name: 'read_file', arguments: '{"path":"notes.md"}', thought_signature: 'SIGNATURE' },
            },
          ],
        },
      ],
    };
    const out = innerRequest(body) as { messages: Array<Record<string, any>> };
    expect(JSON.stringify(out)).not.toMatch(/REASONINGMARKER|SIGNATURE|a1b2c3d4e5f6|secret/);
    expect(Object.keys(out.messages[0]).sort()).toEqual(['content', 'role']);
    expect(Object.keys(out.messages[1]).sort()).toEqual(['content', 'role', 'tool_calls']);
    expect(out.messages[1].tool_calls[0]).toEqual({ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.md"}' } });
  });

  it('replaces tool call ids with aliases numbered by first appearance', () => {
    const call = (id: string, name: string) => ({ id, type: 'function', function: { name, arguments: '{}' } });
    const out = innerRequest({
      model: 'm',
      messages: [
        { role: 'assistant', content: null, tool_calls: [call('call_9f86d081884c', 'a'), call('toolu_01XYZ', 'b')] },
        { role: 'tool', tool_call_id: 'toolu_01XYZ', content: 'b done' },
        { role: 'tool', tool_call_id: 'call_9f86d081884c', content: 'a done' },
        { role: 'assistant', content: null as string | null, tool_calls: [{ type: 'function', function: { name: 'c', arguments: '{}' } }, call('call_fresh', 'd')] },
        { role: 'tool', tool_call_id: 'orphan_id', content: 'd done' },
      ],
    }) as { messages: Array<Record<string, any>> };
    expect(JSON.stringify(out)).not.toMatch(/9f86d081884c|toolu_01XYZ|call_fresh|orphan_id/);
    expect(out.messages[0].tool_calls.map((c: { id: string }) => c.id)).toEqual(['call_1', 'call_2']);
    expect(out.messages[1].tool_call_id).toBe('call_2');
    expect(out.messages[2].tool_call_id).toBe('call_1');
    expect('id' in out.messages[3].tool_calls[0]).toBe(false);
    expect(out.messages[3].tool_calls[1].id).toBe('call_3');
    expect(out.messages[4].tool_call_id).toBe('call_4');
  });

  it('sends only allowlisted top-level fields, of the right type', () => {
    // The fields Hermes v0.23.1 puts on a chat request, plus OpenAI fields that carry text or ids.
    const out = innerRequest({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true, secret: 'secret' },
      temperature: 0.2,
      top_p: 0.9,
      max_tokens: 100,
      max_completion_tokens: 100,
      n: 1,
      presence_penalty: 0,
      frequency_penalty: 0.5,
      seed: 7,
      parallel_tool_calls: false,
      reasoning_effort: 'high',
      reasoning: { enabled: true, effort: 'medium', note: 'secret' },
      chat_template_kwargs: { enable_thinking: false, system_hint: 'secret' },
      response_format: { type: 'json_object' },
      prompt_cache_key: 'secret-cache-key',
      user: 'secret-user',
      metadata: { session: 'secret' },
      logit_bias: { 50256: -100 },
      store: true,
      service_tier: 'auto',
      extra_body: { provider: 'secret' },
      tags: ['secret'],
      logprobs: true,
      top_logprobs: 5,
    });
    expect(JSON.stringify(out)).not.toContain('secret');
    expect(Object.keys(out).sort()).toEqual(
      ['chat_template_kwargs', 'frequency_penalty', 'max_completion_tokens', 'max_tokens', 'messages', 'model', 'n', 'parallel_tool_calls', 'presence_penalty', 'reasoning', 'reasoning_effort', 'response_format', 'seed', 'stream', 'stream_options', 'temperature', 'top_p'].sort()
    );
    const wrongTypes = innerRequest({ model: 'm', messages: [], temperature: 'secret', stream: 'secret', reasoning_effort: 'secret effort words', reasoning: 'secret', stream_options: 'secret', chat_template_kwargs: ['secret'] });
    expect(Object.keys(wrongTypes).sort()).toEqual(['messages', 'model']);
  });
});

describe('nearHeaders', () => {
  it('asks for version 4 and pins the model key', () => {
    const client = newClientKeys();
    const modelKey = 'ab'.repeat(32);
    expect(nearHeaders(client, modelKey)).toEqual({
      'X-Signing-Algo': 'ed25519',
      'X-Client-Pub-Key': client.publicKeyHex,
      'X-Model-Pub-Key': modelKey,
      'X-Encryption-Version': '4',
    });
  });

  it('validates and lowercases the model key', () => {
    const client = newClientKeys();
    const model = newModelKeys();
    const upper = model.publicKeyHex.toUpperCase();
    expect(nearHeaders(client, upper)['X-Model-Pub-Key']).toBe(model.publicKeyHex);
    const { envelope } = encryptRequestV4({ model: 'm', messages: [{ role: 'user', content: 'mixed case' }] }, upper, client, { nowMs: NOW_MS });
    const opened = openRequest(envelope.encrypted_request, model, { clientPubHex: client.publicKeyHex, model: 'm', stream: false });
    expect(opened.inner.messages).toEqual([{ role: 'user', content: 'mixed case' }]);
    for (const bad of ['', 'ab'.repeat(31), 'ab'.repeat(33), `${'ab'.repeat(31)}zz`, ` ${model.publicKeyHex}`]) {
      expect(() => nearHeaders(client, bad)).toThrow('NEAR model key isn’t a 32-byte hex value');
      expect(() => encryptRequestV4({ model: 'm', messages: [] }, bad, client, { nowMs: NOW_MS })).toThrow('NEAR model key isn’t a 32-byte hex value');
    }
  });
});
