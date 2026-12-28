import { describe, expect, it } from 'vitest';
import { errorIdentity, errorName, errorText } from '../errorText';

describe('errorText', () => {
  it('reads an Error message and stringifies anything else', () => {
    expect(errorText(new TypeError('bad input'))).toBe('bad input');
    expect(errorText('plain')).toBe('plain');
    expect(errorText(42)).toBe('42');
  });

  it('gives the fallback for a non-Error or an empty message', () => {
    expect(errorText(new Error('bad input'), 'Try again.')).toBe('bad input');
    expect(errorText(new Error(''), 'Try again.')).toBe('Try again.');
    expect(errorText({ code: 1 }, 'Try again.')).toBe('Try again.');
    expect(errorText(undefined, 'Try again.')).toBe('Try again.');
  });
});

describe('errorIdentity', () => {
  it('reads the name and code and never the message', () => {
    const refused = Object.assign(new TypeError('secret path'), { code: 'ENOENT' });
    expect(errorIdentity(refused)).toEqual({ errorName: 'TypeError', errorCode: 'ENOENT' });
    expect(errorIdentity(new Error('secret path'))).toEqual({ errorName: 'Error' });
  });

  it('has nothing to say about a value that is not an object', () => {
    expect(errorIdentity('secret path')).toEqual({});
    expect(errorIdentity(null)).toEqual({});
  });
});

describe('errorName', () => {
  it('reads the class name and never the message', () => {
    expect(errorName(new TypeError('secret path'))).toBe('TypeError');
    expect(errorName('secret path')).toBe('string');
    expect(errorName(undefined)).toBe('undefined');
  });
});
