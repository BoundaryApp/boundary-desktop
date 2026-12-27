import { describe, expect, expectTypeOf, it } from 'vitest';
import { isOneOf } from '../isOneOf';

const ROLES = ['editor', 'reader'] as const;

describe('isOneOf', () => {
  it('narrows a value in the list to its items', () => {
    const value: unknown = 'reader';
    expect(isOneOf(ROLES, value)).toBe(true);
    if (isOneOf(ROLES, value)) expectTypeOf(value).toEqualTypeOf<'editor' | 'reader'>();
  });

  it.each(['owner', '', null, undefined, 1, ['reader']])('refuses %j', (value) => {
    expect(isOneOf(ROLES, value)).toBe(false);
  });

  it('compares by type as well as value', () => {
    expect(isOneOf([10, 20], 10)).toBe(true);
    expect(isOneOf([10, 20], '10')).toBe(false);
  });
});
