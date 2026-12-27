import { describe, expect, it } from 'vitest';
import { filledText, finiteNumber, textOr } from '../coerce';

const notStrings = [7, Number.NaN, true, null, undefined, {}, ['a']];

describe('textOr', () => {
  it.each(['a', ' a ', '', '  '])('keeps the string %j as it is', (value) => {
    expect(textOr(value, 'fallback')).toBe(value);
  });

  it.each(notStrings)('gives the fallback for %j', (value) => {
    expect(textOr(value, 'fallback')).toBe('fallback');
    expect(textOr(value, null)).toBeNull();
    expect(textOr(value, undefined)).toBeUndefined();
  });
});

describe('filledText', () => {
  it.each(['a', ' a ', '0'])('keeps %j without trimming it', (value) => {
    expect(filledText(value)).toBe(value);
  });

  it.each(['', '  ', '\n\t', ...notStrings])('gives null for %j', (value) => {
    expect(filledText(value)).toBeNull();
  });
});

describe('finiteNumber', () => {
  it.each([0, -1.5, 7])('keeps %j', (value) => {
    expect(finiteNumber(value)).toBe(value);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '7', '', true, null, undefined, {}])(
    'gives null for %j',
    (value) => {
      expect(finiteNumber(value)).toBeNull();
    }
  );
});
