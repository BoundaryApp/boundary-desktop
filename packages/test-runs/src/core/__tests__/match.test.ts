import { describe, expect, it } from 'vitest';
import { matches, matchesState } from '../match';

describe('matches', () => {
  it('matches on every listed key and nothing else', () => {
    expect(matches({ id: 'm1', confirmed: true }, { id: 'm1', confirmed: true, author: 'a' })).toBe(true);
    expect(matches({ id: 'm1', confirmed: true }, { id: 'm1', confirmed: false })).toBe(false);
    expect(matches({}, { id: 'x' })).toBe(true);
  });

  it('compares strictly and fails on a missing key', () => {
    expect(matches({ n: 1 }, { n: '1' })).toBe(false);
    expect(matches({ id: 'a' }, {})).toBe(false);
  });
});

describe('matchesState', () => {
  it('passes when any listed item matches', () => {
    expect(matchesState({ id: 'm2', left: true }, { messages: [{ id: 'm1', left: false }, { id: 'm2', left: true }] })).toBe(true);
    expect(matchesState({ id: 'm3' }, { messages: [{ id: 'm1' }] })).toBe(false);
  });

  it('fails on an empty list, even when the match is empty', () => {
    expect(matchesState({ id: 'm1' }, { members: [] })).toBe(false);
    expect(matchesState({}, { messages: [] })).toBe(false);
  });

  it('matches a result without a single list as a whole', () => {
    expect(matchesState({ ok: true }, { ok: true, extra: 1 })).toBe(true);
    expect(matchesState({ ok: false }, { ok: true })).toBe(false);
  });
});
