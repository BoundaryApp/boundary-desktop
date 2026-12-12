import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ComposerZoneLineView } from '../ComposerZoneLine';
import { ZoneRing } from '../ZoneRing';
import { toolRoutes, type WordsRoute, type WordsZones } from '../composerZones';

afterEach(cleanup);

/** The ring's shape, without color: what it looks like in grayscale. */
function shape(svg: Element): string {
  const parts = [...svg.children].map((child) =>
    child.tagName === 'path' ? 'path' : child.getAttribute('fill') === 'none' ? (child.getAttribute('stroke-dasharray') ? 'dashed' : 'ring') : 'dot'
  );
  return parts.join('+');
}

describe('ZoneRing', () => {
  it('gives each zone its own shape, and the dot only to data on this Mac', () => {
    const { container } = render(
      <>
        <ZoneRing zone="inside" onThisMac />
        <ZoneRing zone="inside" />
        <ZoneRing zone="edge" onThisMac />
        <ZoneRing zone="outside" onThisMac />
      </>
    );
    const shapes = [...container.querySelectorAll('svg')].map(shape);
    expect(shapes).toEqual(['ring+dot', 'ring', 'dashed', 'path+path']);
    expect(new Set(shapes).size).toBe(4);
  });

  it('names the zone for screen readers unless the text beside it does', () => {
    render(<ZoneRing zone="inside" onThisMac />);
    expect(screen.getByRole('img', { name: 'Inside, on this Mac' })).toBeTruthy();
    cleanup();
    const { container } = render(<ZoneRing zone="outside" decorative />);
    expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('draws at 12, 16 and 24 px from one 24-unit view box', () => {
    for (const size of [12, 16, 24] as const) {
      const { container } = render(<ZoneRing zone="edge" size={size} />);
      const svg = container.querySelector('svg')!;
      expect([svg.getAttribute('width'), svg.getAttribute('viewBox')]).toEqual([String(size), '0 0 24 24']);
      cleanup();
    }
  });

  it('colors by zone with success, brand and muted text, never an error or warning color', () => {
    const css = readFileSync(join(__dirname, '../zones.css'), 'utf8');
    expect(css).toMatch(/\.wb-zone-ring\.is-inside \{\s*color: var\(--ok\);/);
    expect(css).toMatch(/\.wb-zone-ring\.is-edge \{\s*color: var\(--brand\);/);
    expect(css).toMatch(/\.wb-zone-ring\.is-outside \{\s*color: var\(--text-muted\);/);
    expect(css).not.toMatch(/--(danger|warn)/);
  });
});

describe('level C badge', () => {
  it('keeps the neutral base colors, so it agrees with the outside ring', () => {
    const css = readFileSync(join(__dirname, '../../inference/inference.css'), 'utf8');
    expect(css).not.toMatch(/\.wb-conf-level\.is-c\b/);
    expect(css).toMatch(/\.wb-conf-level \{[^}]*color: var\(--text-muted\);/);
  });
});

function route(overrides: Partial<WordsRoute>): WordsRoute {
  return {
    zone: 'inside',
    onThisMac: true,
    destination: 'This Mac',
    reason: 'The model runs on this Mac.',
    label: 'Local · qwen3:8b',
    short: 'on this Mac',
    ...overrides,
  };
}

const LOCAL_WORDS: WordsZones = { next: route({}), fallback: null };

describe('ComposerZoneLineView', () => {
  it('collapses to Inside the boundary when every route is inside', () => {
    render(<ComposerZoneLineView words={LOCAL_WORDS} tools={toolRoutes(['read_file'])} toolsEnabled />);
    const line = screen.getByRole('button', { name: /Where the next message goes/ });
    expect(line.textContent).toBe('Inside the boundaryDetails');
    expect(line.getAttribute('aria-label')).toBe('Where the next message goes: Inside the boundary');
  });

  it('shows each outside tool and opens each route’s destination and reason', () => {
    render(
      <ComposerZoneLineView
        words={LOCAL_WORDS}
        tools={toolRoutes(['read_file', 'mcp__searxng__searxng_web_search', 'notes_sync'])}
        toolsEnabled
      />
    );
    const line = screen.getByRole('button', { name: /Where the next message goes/ });
    expect(line.getAttribute('aria-label')).toBe(
      'Where the next message goes: Words: inside, on this Mac · Web search: outside · notes_sync: outside · Other tools: inside'
    );
    fireEvent.click(line);
    const pop = screen.getByRole('dialog', { name: 'Where the next message goes' });
    const rows = within(pop).getAllByRole('listitem').map((row) => row.textContent);
    expect(rows).toEqual([
      'Your words and the replyLocal · qwen3:8bThe model runs on this Mac.',
      'Web searchSearch engines, through your search gateThe search engine sees each query.',
      'notes_syncUnknownBoundary doesn’t know where this tool sends data.',
      'Other toolsYour stackThis tool reads and writes inside your stack.',
    ]);
  });

  it('names a fallback to a lower zone', () => {
    const words: WordsZones = {
      next: route({}),
      fallback: route({ zone: 'outside', onThisMac: false, label: 'OpenRouter · qwen3.8-27b', short: 'OpenRouter' }),
    };
    render(<ComposerZoneLineView words={words} tools={[]} toolsEnabled />);
    fireEvent.click(screen.getByRole('button', { name: /Where the next message goes/ }));
    expect(
      screen.getByText('If Local · qwen3:8b can’t answer, this chat falls back to OpenRouter · qwen3.8-27b: outside.')
    ).toBeTruthy();
  });

  it('shows a pool provider’s level badge and says the Tools switch doesn’t remove tools', () => {
    const words: WordsZones = {
      next: route({ zone: 'edge', onThisMac: false, level: 'B', label: 'Confidential · Qwen 3.8 27B', short: 'NEAR AI Cloud, level B' }),
      fallback: null,
    };
    render(<ComposerZoneLineView words={words} tools={toolRoutes(['memory'])} toolsEnabled={false} />);
    const line = screen.getByRole('button', { name: /Where the next message goes/ });
    expect(line.getAttribute('aria-label')).toContain('Words: at the edge, NEAR AI Cloud, level B');
    fireEvent.click(line);
    const pop = screen.getByRole('dialog', { name: 'Where the next message goes' });
    expect(within(pop).getByTitle(/^Level B/)).toBeTruthy();
    expect(within(pop).getByText(/The Tools switch is off/)).toBeTruthy();
  });

  it('counts tools it couldn’t read as outside', () => {
    render(<ComposerZoneLineView words={LOCAL_WORDS} tools={null} toolsEnabled />);
    const line = screen.getByRole('button', { name: /Where the next message goes/ });
    expect(line.getAttribute('aria-label')).toBe('Where the next message goes: Words: inside, on this Mac · Tools: not known');
  });
});
