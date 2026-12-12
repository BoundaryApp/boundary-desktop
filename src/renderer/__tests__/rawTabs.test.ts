import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { attributes, ownAttributes, renderer, root, sources, ui } from './jsxScan';

// A tab, tablist or tabpanel written by hand instead of Tabs from components/ui (ADR 0018 §5).

const TAB_ROLE = /(?:^|\s)role=(?:"tab(?:list|panel)?"|'tab(?:list|panel)?'|\{\s*["']tab(?:list|panel)?["']\s*\})/;

/** Opening tags whose own attributes hold `role="tab"`, `"tablist"` or `"tabpanel"`. */
function countRaw(source: string): number {
  let count = 0;
  for (const match of source.matchAll(/<([A-Za-z][\w.]*)\b/g)) {
    if (TAB_ROLE.test(ownAttributes(attributes(source, match.index + match[0].length)))) count += 1;
  }
  return count;
}

const counts = new Map(
  sources(renderer, ui)
    .map((path) => [relative(root, path), countRaw(readFileSync(path, 'utf8'))] as const)
    .filter(([, count]) => count > 0),
);

describe('raw tabs', () => {
  it('counts tab parts', () => {
    expect(countRaw('<div role="tablist" />')).toBe(1);
    expect(countRaw('<TabsList /><TabsTrigger value="a" /><TabsContent value="a" />')).toBe(0);
    expect(countRaw('<Panel end={<div role="tab" />} />')).toBe(1);
    expect(countRaw("<section role={'tabpanel'} />")).toBe(1);
    expect(countRaw('<div role="table" /><td role="tabular" />')).toBe(0);
  });

  it('no file has hand-built tab parts', () => {
    const found = [...counts].map(([file, count]) => `${file}: ${count} hand-built tab parts. Use Tabs from components/ui.`);
    expect(found).toEqual([]);
  });
});
