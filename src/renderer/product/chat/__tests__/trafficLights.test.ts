import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(join(here, rel), 'utf8');

const workbench = read('../workbench.css');
const tokens = read('../../../../../packages/ui/src/styles/tokens.css');
const mainWindow = read('../../../../main/mainWindow.ts');

/** The declarations of every rule whose selector list is exactly `selector`. */
function rules(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...css.matchAll(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'gm'))].map((m) => m[1]).join('');
}

/** A length of px values and --space tokens, summed (`calc(a + b)` or a single term). */
function px(value: string): number {
  return [...value.matchAll(/var\((--space-[\w-]+)\)|(\d+)px/g)].reduce((sum, [, token, raw]) => {
    if (raw) return sum + Number(raw);
    const found = tokens.match(new RegExp(`${token}:\\s*(\\d+)px`));
    if (!found) throw new Error(`no token ${token}`);
    return sum + Number(found[1]);
  }, 0);
}

function declared(css: string, property: string): string {
  const found = css.match(new RegExp(`(?:^|;|\\s)${property}:\\s*([^;]+);`));
  if (!found) throw new Error(`no ${property}`);
  return found[1];
}

// The traffic lights are three 12px buttons 20px apart, from trafficLightPosition.x. The Show
// sidebar button is placed inside the area right of the 48px icon rail.
const ICON_RAIL = 48;
const lightsX = Number(mainWindow.match(/trafficLightPosition:\s*\{\s*x:\s*(\d+)/)?.[1]);
const lightsEnd = lightsX + 2 * 20 + 12;

describe('the Show sidebar button on macOS', () => {
  const darwin = rules(workbench, "html[data-platform='darwin'] .wb-left-show");

  it('starts clear of the traffic lights', () => {
    expect(lightsX).toBeGreaterThan(0);
    expect(ICON_RAIL + px(declared(darwin, 'left'))).toBeGreaterThanOrEqual(lightsEnd + 8);
  });

  it('leaves the header room past the moved button', () => {
    const head = rules(
      workbench,
      "html[data-platform='darwin'] .wb-center:has(~ .wb-left-show) :is(.wb-thread-head, .wb-tasks-board-head)"
    );
    const buttonWidth = px('var(--space-8)');
    expect(px(declared(head, 'padding-left'))).toBeGreaterThanOrEqual(px(declared(darwin, 'left')) + buttonWidth);
  });
});

describe('the left panel’s top row on macOS', () => {
  it('starts its first button clear of the traffic lights, where the Show sidebar button is', () => {
    const head = px(declared(rules(workbench, "html[data-platform='darwin'] .wb-left-head"), 'padding-left'));
    expect(ICON_RAIL + head).toBeGreaterThanOrEqual(lightsEnd + 8);
    expect(head).toBe(px(declared(rules(workbench, "html[data-platform='darwin'] .wb-left-show"), 'left')));
  });
});

describe('the project panel’s Inference footer', () => {
  it('drops the pane margins that would push it past the window’s bottom edge', () => {
    const foot = rules(read('../projectPanel.css'), '.wb-pp-foot .wb-inf-foot');
    expect(declared(foot, 'margin')).toBe('0');
    expect(declared(foot, 'position')).toBe('static');
  });
});
