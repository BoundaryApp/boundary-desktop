import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderer, root, sources } from './jsxScan';

// An error that writes one of these classes itself isn't announced unless it also remembers
// role="alert". FormError in @boundaryapp/ui/alert does both.
const ALLOWED: Record<string, number> = {
  // Two field hints that check the text as it's typed, so an alert would interrupt typing.
  'src/renderer/product/CalendarsPanel.tsx': 2,
  // One line that carries a save's success as well as its failure, with the role to match.
  'src/renderer/product/inference/ModelConnections.tsx': 1,
  // Two lasting states of the voice (its last calibration failed, STYLE.md is too long), there
  // whenever the card is, so an alert would announce them on every visit.
  'src/renderer/product/writingVoices/WritingVoiceCard.tsx': 2,
};

/** Uses of the classes in markup, not `.wb-sheet-error` selectors. */
const ERROR_LINE = /(?<![.\w-])(?:wb-(?:sheet|inf|voice)-error|wb-inference-note[^"`]*\bis-bad)(?![\w-])/g;
const countRaw = (source: string): number => source.match(ERROR_LINE)?.length ?? 0;

describe('hand-written form errors', () => {
  it('counts the classes but not a selector or a longer name', () => {
    expect(countRaw('<p className="wb-sheet-error">x</p><p className={cn("wb-sheet-error", y)} />')).toBe(2);
    expect(countRaw("one('.wb-sheet-error'); <p className=\"wb-sheet-errors\" />")).toBe(0);
    expect(countRaw('<p className="wb-inf-error">x</p><p className="wb-voice-error">x</p>')).toBe(2);
    expect(countRaw('<p className="wb-inference-note is-bad">x</p>')).toBe(1);
    expect(countRaw("<p className={`wb-inference-note${bad ? ' is-bad' : ''}`} />")).toBe(1);
    expect(countRaw('<p className="wb-inference-note">x</p><p className="is-bad" />')).toBe(0);
  });

  it('match their allowances: use <FormError> for a new one, and lower the count when one goes', () => {
    // Some copies of this repository have no experiments.
    const experiments = join(root, 'src', 'experiments');
    const counts = [...sources(renderer), ...(existsSync(experiments) ? sources(experiments) : [])]
      .map((path) => [relative(root, path), countRaw(readFileSync(path, 'utf8'))] as const)
      .filter(([, count]) => count > 0);
    expect(Object.fromEntries(counts)).toEqual(ALLOWED);
  });
});
