import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { attributes, renderer, root, sources, ui } from './jsxScan';

// A text field, text area or select written as a raw element instead of rendering Input,
// Textarea or NativeSelect from components/ui (ADR 0063). No file may have one.

// Inputs that aren't text fields: choice controls (rawChoiceControls.test.ts), the range slider,
// hidden and file inputs. A dynamic type={…} counts as a text field.
const NOT_TEXT = /(?:^|\s)type=(?:"(?:checkbox|radio|range|hidden|file)"|'(?:checkbox|radio|range|hidden|file)'|\{\s*["'](?:checkbox|radio|range|hidden|file)["']\s*\})/;

/** Opening tags that are a raw text input, text area or select. */
function countRaw(source: string): number {
  let count = 0;
  for (const match of source.matchAll(/<(input|textarea|select)\b/g)) {
    if (match[1] !== 'input' || !NOT_TEXT.test(attributes(source, match.index + match[0].length))) count += 1;
  }
  return count;
}

const counts = new Map(
  sources(renderer, ui)
    .map((path) => [relative(root, path), countRaw(readFileSync(path, 'utf8'))] as const)
    .filter(([, count]) => count > 0),
);

describe('raw form controls', () => {
  it('counts raw text fields, text areas and selects', () => {
    expect(countRaw('<input\n  value={a > b ? "x" : "y"}\n  className="mono"\n/>')).toBe(1);
    expect(countRaw('<input type="checkbox" /><input type="range" /><input type={"hidden"} />')).toBe(0);
    expect(countRaw('<input type={kind} /><textarea rows={3} /><select value="a">')).toBe(3);
    expect(countRaw('<Input /><Textarea variant="bare" /><NativeSelect size="sm" /><selection />')).toBe(0);
  });

  it('no file has a raw text field, text area or select', () => {
    const found = [...counts].map(
      ([file, count]) => `${file}: ${count} raw form controls. Use Input, Textarea or NativeSelect from components/ui.`,
    );
    expect(found).toEqual([]);
  });
});
