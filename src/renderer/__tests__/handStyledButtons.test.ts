import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { attributes, renderer, root, sources } from './jsxScan';
import allowances from './handStyledButtons.allowances.json';

// A <button> that takes the button look from workbench classes instead of rendering
// <Button> from @boundaryapp/ui/button (ADR 0061). Each file may keep the count in the
// allowances file while call sites move; counts only go down.
const HAND_STYLED = /\bwb-btn\b|\bwb-btn-|\bwb-inference-btn\b/;

/** Opening `<button …>` tags whose attributes name a workbench button class. */
function countHandStyled(source: string): number {
  let count = 0;
  for (const match of source.matchAll(/<button\b/g)) {
    if (HAND_STYLED.test(attributes(source, match.index + match[0].length))) count += 1;
  }
  return count;
}

const counts = new Map(
  sources(renderer)
    .map((path) => [relative(root, path), countHandStyled(readFileSync(path, 'utf8'))] as const)
    .filter(([, count]) => count > 0),
);
const allowed = allowances as Record<string, number>;

describe('hand-styled buttons', () => {
  it('counts a multi-line button tag with a workbench class', () => {
    expect(countHandStyled('<button\n  type="button"\n  className="wb-btn-tiny is-danger"\n>x</button>')).toBe(1);
    expect(countHandStyled('<button className="wb-row">x</button><Button variant="secondary" />')).toBe(0);
    expect(countHandStyled('<button onClick={() => go(a > b)} className={`wb-btn-ghost ${x}`}>x</button>')).toBe(1);
    // A comment's apostrophe doesn't open a string; a menu item's is-danger isn't a button look.
    expect(countHandStyled("<button onClick={() => {\n  // doesn't reopen\n}} className=\"wb-icon-btn\">x</button><p className=\"wb-btn-tiny\" />")).toBe(0);
    expect(countHandStyled('<button role="menuitem" className="is-danger">Leave</button>')).toBe(0);
  });

  it('no file has more hand-styled buttons than its allowance', () => {
    const over = [...counts]
      .filter(([file, count]) => count > (allowed[file] ?? 0))
      .map(([file, count]) => `${file}: ${count} hand-styled buttons, allowance ${allowed[file] ?? 0}. Use <Button> from @boundaryapp/ui/button.`);
    expect(over).toEqual([]);
  });

  it('allowances are not stale', () => {
    const stale = Object.entries(allowed)
      .filter(([file, allowance]) => !existsSync(join(root, file)) || (counts.get(file) ?? 0) !== allowance)
      .map(([file]) => `${file}: lower the allowance to ${counts.get(file) ?? 0}.`);
    expect(stale).toEqual([]);
  });
});
