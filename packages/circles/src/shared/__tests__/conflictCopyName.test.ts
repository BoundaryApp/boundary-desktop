import { describe, expect, it } from 'vitest';
import { conflictOriginal, conflictPath } from '../conflictCopyName';

describe('conflictOriginal', () => {
  it.each([
    ['a plain name', 'covers/brief.md', 'Sam', 1],
    ['brackets in the member’s name', 'brief.md', 'Sam (work)', 1],
    ['an opening bracket in the member’s name', 'brief.md', 'Sam :(', 1],
    ['a dot in the member’s name', 'brief.md', 'J. Doe', 1],
    ['no extension', 'bin/Makefile', 'Sam (work)', 1],
    ['no extension and a dot in the member’s name', 'Makefile', 'J. Doe', 1],
    ['a hidden file', 'app/.gitignore', 'Sam', 1],
    ['a hidden file with an extension', '.eslintrc.json', 'Sam', 1],
    ['two extensions', 'a.tar.gz', 'S/a\\m', 1],
    ['a second attempt', 'brief.md', 'Sam (work)', 2],
    ['brackets in the file’s name', 'brief (final).md', 'Sam', 1],
    ['brackets after the last dot', 'notes.txt (old)', 'Sam', 1],
    ['a copy of a conflict copy', 'brief (conflict, Sam).md', 'Bo (home)', 1],
    ['a copy of a conflict copy whose marker holds the last dot', 'Makefile (conflict, J. Doe)', 'Bo', 1],
    ['a folder named like a conflict copy', 'old (conflict, Sam)/brief.md', 'Bo', 3],
  ])('undoes conflictPath for %s', (_case, path, name, attempt) => {
    const copy = conflictPath(path, name, attempt);
    expect(copy).not.toBe(path);
    expect(conflictOriginal(copy)).toBe(path);
  });

  it.each(['brief.md', 'brief (final).md', 'old (conflict, Sam)/brief.md'])('leaves %s, which has no marker, alone', (path) => {
    expect(conflictOriginal(path)).toBe(path);
  });
});
