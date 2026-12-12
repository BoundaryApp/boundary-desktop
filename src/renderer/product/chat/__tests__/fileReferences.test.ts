import { describe, expect, it } from 'vitest';
import { fileReferencesIn, formatReferenceValue, withFileReference, withoutFileReference } from '../fileReferences';

describe('@file: references (Hermes agent/context_references.py)', () => {
  it('quotes a path with spaces or brackets using the first quote it lacks', () => {
    expect(formatReferenceValue('notes/a.md')).toBe('notes/a.md');
    expect(formatReferenceValue('week 49.md')).toBe('`week 49.md`');
    expect(formatReferenceValue('a `b` (c).md')).toBe('"a `b` (c).md"');
    expect(formatReferenceValue('`"x y')).toBe("'`\"x y'");
  });

  it('quotes endings Hermes would read as a line range or drop as punctuation', () => {
    expect(formatReferenceValue('chapter:3')).toBe('`chapter:3`');
    expect(formatReferenceValue('notes:2-9')).toBe('`notes:2-9`');
    expect(formatReferenceValue('draft?')).toBe('`draft?`');
    expect(formatReferenceValue('notes.')).toBe('`notes.`');
    expect(formatReferenceValue('notes.md')).toBe('notes.md');
  });

  it("keeps a quoted reference's line range in its token and drops a bare one's punctuation", () => {
    const [quoted, bare] = fileReferencesIn('read @file:"a b.md":5 then @file:c.md.');
    expect(quoted).toMatchObject({ token: '@file:"a b.md":5', path: 'a b.md' });
    expect(bare).toMatchObject({ token: '@file:c.md', path: 'c.md' });
  });

  it('reads bare and quoted references, not ones inside a word or path', () => {
    const refs = fileReferencesIn('see @file:a.md and @file:`b c.md`, not me@file:x or /@file:y');
    expect(refs.map((r) => r.path)).toEqual(['a.md', 'b c.md']);
  });

  it('adds with a space before it and leaves a duplicate out', () => {
    expect(withFileReference('', 'a.md')).toBe('@file:a.md ');
    expect(withFileReference('hi', 'a.md')).toBe('hi @file:a.md ');
    expect(withFileReference('@file:a.md ', 'a.md')).toBe('@file:a.md ');
  });

  it('removes a reference and one space beside it', () => {
    const text = '@file:a.md compare';
    expect(withoutFileReference(text, fileReferencesIn(text)[0]!)).toBe('compare');
    const tail = 'compare @file:a.md';
    expect(withoutFileReference(tail, fileReferencesIn(tail)[0]!)).toBe('compare ');
  });
});
