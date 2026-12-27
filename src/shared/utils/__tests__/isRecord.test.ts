import { describe, expect, it } from 'vitest';
import { isRecord, recordOf } from '../isRecord';

describe('isRecord and recordOf', () => {
  it('keeps the same object, so writes to it stick', () => {
    const value = { a: 1 };
    expect(isRecord(value)).toBe(true);
    expect(recordOf(value)).toBe(value);
  });

  it.each([null, undefined, 'text', 7, true, ['a']])('reads %j as an empty object', (value) => {
    expect(isRecord(value)).toBe(false);
    expect(recordOf(value)).toEqual({});
  });
});
