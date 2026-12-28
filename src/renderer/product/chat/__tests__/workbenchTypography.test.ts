import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, '../workbench.css'), 'utf8');
const styles = join(here, '../../../../../packages/ui/src/styles');
const tokens = readFileSync(join(styles, 'tokens.css'), 'utf8');

describe('workbench transcript type', () => {
  it('keeps chrome on IBM Plex Sans at 13px', () => {
    expect(tokens).toContain('--font-ui: "IBM Plex Sans Variable", "IBM Plex Sans"');
    expect(tokens).toContain('--size-ui: 13px;');
    const page = readFileSync(join(styles, 'page.css'), 'utf8');
    expect(page).toMatch(/\.wb-page \{[^}]*font-family: var\(--font-ui\);[^}]*font-size: var\(--size-ui\);/);
  });

  it('defaults assistant prose to IBM Plex Serif at 15.5px / 1.7, read through the reply tokens', () => {
    expect(tokens).toContain('--font-prose: "IBM Plex Serif"');
    expect(tokens).toContain('--font-reply: var(--font-prose);');
    expect(tokens).toContain('--size-prose: 15.5px;');
    expect(tokens).toContain('--leading-prose: 1.7;');
    expect(css).toMatch(/\.wb-prose \{[\s\S]*?font-family: var\(--font-reply\);/);
    expect(css).toMatch(/\.wb-prose \{[\s\S]*?font-size: var\(--size-prose\);/);
    expect(css).toMatch(/\.wb-prose \{[\s\S]*?line-height: var\(--leading-prose\);/);
  });

  it('opens the feed rhythm off chrome density', () => {
    expect(css).toContain('padding: 28px var(--chat-inline) var(--space-10);');
    expect(css).toContain('gap: 28px;');
    expect(css).toContain('padding: var(--space-3) var(--space-4);');
    expect(css).toContain('font-size: var(--size-title);');
    expect(css).toContain('min-height: 64px;');
  });

  it('pairs code with IBM Plex Mono', () => {
    expect(tokens).toContain('--font-mono: "IBM Plex Mono"');
  });

  it('puts create on 28px section plus buttons', () => {
    const rail = readFileSync(join(here, '../ChatRail.tsx'), 'utf8');
    expect(rail.match(/size="icon-sm"/g)?.length).toBe(1);
    const whosHere = readFileSync(join(here, '../WhosHere.tsx'), 'utf8');
    expect(whosHere.match(/size="icon-sm"/g)?.length).toBe(1);
    expect(tokens).toContain('--control-height-sm: 28px;');
  });

  it('keeps rail titles quieter than transcript ink until hover or selected', () => {
    expect(css).toMatch(/\.wb-row \{[\s\S]*?color: var\(--text-muted\);/);
    expect(css).toMatch(
      /\.wb-row:hover,\s*\.wb-row\.is-on \{[\s\S]*?color: var\(--text\);/
    );
    expect(css).toContain('.wb-prose {\n  color: var(--text);');
  });

  it('styles the scope switcher, its triggers and its menu', () => {
    expect(css).toContain('.wb-scope-btn,');
    expect(css).toContain('.wb-scope-chip {');
    expect(css).toContain('.wb-proj-menu {');
    expect(css).toContain('.wb-proj-menu-list {');
    expect(css).toContain('.wb-proj-menu-action {');
  });

  it('scrolls project options without hiding New project', () => {
    expect(css).toMatch(/\.wb-proj-menu \{[\s\S]*?overflow: hidden;/);
    expect(css).toMatch(/\.wb-proj-menu-list \{[\s\S]*?overflow-y: auto;/);
    expect(css).toMatch(/\.wb-proj-menu-footer \{[\s\S]*?flex-shrink: 0;/);
  });
});
