import { describe, expect, it } from 'vitest';
import { errorName, errorText } from '../errorText';

describe('errorText', () => {
  it('reads an Error message and stringifies anything else', () => {
    expect(errorText(new TypeError('bad input'))).toBe('bad input');
    expect(errorText('plain')).toBe('plain');
    expect(errorText(42)).toBe('42');
  });
});

describe('errorName', () => {
  it('reads the class name and never the message', () => {
    expect(errorName(new TypeError('secret path'))).toBe('TypeError');
    expect(errorName('secret path')).toBe('string');
    expect(errorName(undefined)).toBe('undefined');
  });
});
