import { describe, expect, it } from 'vitest';
import { LINK_CHUNK_BYTES, parseLinkFrame } from '../stackLinkWire';

describe('parseLinkFrame', () => {
  it('reads each kind of frame', () => {
    const b = new Uint8Array([1, 2]);
    expect(parseLinkFrame({ t: 'data', b })).toEqual({ t: 'data', b });
    expect(parseLinkFrame({ t: 'credit', n: 1 })).toEqual({ t: 'credit', n: 1 });
    expect(parseLinkFrame({ t: 'end' })).toEqual({ t: 'end' });
    expect(parseLinkFrame({ t: 'error', code: 'ECONNRESET' })).toEqual({ t: 'error', code: 'ECONNRESET' });
  });

  it('gives an error without a string code the code ERR', () => {
    expect(parseLinkFrame({ t: 'error' })).toEqual({ t: 'error', code: 'ERR' });
    expect(parseLinkFrame({ t: 'error', code: 5 })).toEqual({ t: 'error', code: 'ERR' });
  });

  it('takes data up to LINK_CHUNK_BYTES, without copying it', () => {
    const b = new Uint8Array(LINK_CHUNK_BYTES);
    const frame = parseLinkFrame({ t: 'data', b });
    expect(frame?.t === 'data' && frame.b === b).toBe(true);
    expect(parseLinkFrame({ t: 'data', b: new Uint8Array(LINK_CHUNK_BYTES + 1) })).toBeNull();
  });

  it.each([
    ['data that isn’t bytes', { t: 'data', b: 'abc' }],
    ['data as a plain array', { t: 'data', b: [1, 2] }],
    ['data without bytes', { t: 'data' }],
    ['no credit', { t: 'credit', n: 0 }],
    ['negative credit', { t: 'credit', n: -1 }],
    ['fractional credit', { t: 'credit', n: 1.5 }],
    ['credit past the safe integers', { t: 'credit', n: Number.MAX_SAFE_INTEGER + 1 }],
    ['credit as text', { t: 'credit', n: '5' }],
    ['an unknown tag', { t: 'pause' }],
    ['no tag', {}],
    ['an array', [{ t: 'end' }]],
    ['text', 'end'],
    ['null', null],
    ['undefined', undefined],
  ])('refuses %s', (_name, value) => {
    expect(parseLinkFrame(value)).toBeNull();
  });
});
