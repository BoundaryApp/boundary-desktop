import { describe, expect, it } from 'vitest';
import { errorFromKind, errorName } from '../gatewayCommon';

describe('errorName', () => {
  it('names the class, then the error’s own code, else its cause’s', () => {
    expect(errorName(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))).toBe('TypeError:ECONNREFUSED');
    expect(errorName(Object.assign(new Error('closed'), { code: 'SESSION_CLOSED' }))).toBe('Error:SESSION_CLOSED');
    expect(errorName(Object.assign(new Error('x'), { code: 'OWN' }, { cause: { code: 'CAUSE' } }))).toBe('Error:OWN');
    expect(errorName(new Error('plain'))).toBe('Error');
    expect(errorName(Object.assign(new Error('n'), { code: 7 }))).toBe('Error');
    expect(errorName('text')).toBe('string');
  });
});

describe('errorFromKind', () => {
  it('rebuilds an error whose errorName matches the one sent', () => {
    const sent = Object.assign(new RangeError('Out of range'), { code: 'ERR_OUT' });
    const rebuilt = errorFromKind(sent.message, errorName(sent));
    expect(rebuilt.message).toBe('Out of range');
    expect(errorName(rebuilt)).toBe('RangeError:ERR_OUT');
    expect(errorName(errorFromKind('m', 'TimeoutError'))).toBe('TimeoutError');
  });

  it('is a plain Error without a kind', () => {
    expect(errorName(errorFromKind('m'))).toBe('Error');
    expect(errorName(errorFromKind('m', ''))).toBe('Error');
  });
});
