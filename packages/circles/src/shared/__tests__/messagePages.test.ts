import { describe, expect, it } from 'vitest';
import { MESSAGE_PAGE_DEFAULT, MESSAGE_PAGE_MAX, clampPageSize } from '../messagePages';

describe('clampPageSize', () => {
  it('keeps a whole size in range', () => {
    expect(clampPageSize(1)).toBe(1);
    expect(clampPageSize(37)).toBe(37);
    expect(clampPageSize(MESSAGE_PAGE_MAX)).toBe(MESSAGE_PAGE_MAX);
  });

  it('rounds a fraction down', () => {
    expect(clampPageSize(2.5)).toBe(2);
  });

  it('raises zero and negatives to one and caps large sizes', () => {
    expect(clampPageSize(0)).toBe(1);
    expect(clampPageSize(-4)).toBe(1);
    expect(clampPageSize(MESSAGE_PAGE_MAX + 1)).toBe(MESSAGE_PAGE_MAX);
  });

  it('gives the default for a missing, NaN or infinite size', () => {
    expect(clampPageSize(undefined)).toBe(MESSAGE_PAGE_DEFAULT);
    expect(clampPageSize(Number.NaN)).toBe(MESSAGE_PAGE_DEFAULT);
    expect(clampPageSize(Number.POSITIVE_INFINITY)).toBe(MESSAGE_PAGE_DEFAULT);
    expect(clampPageSize(Number.NEGATIVE_INFINITY)).toBe(MESSAGE_PAGE_DEFAULT);
  });
});
