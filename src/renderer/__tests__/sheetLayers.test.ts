import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The agent button's window floats over the screens. A sheet has to cover it, or a dialog
// would leave the window's controls clickable above its backdrop.

const folders = ['src/renderer', 'packages/ui/src'].map((folder) => join(import.meta.dirname, '../../..', folder));

const stylesheets = folders.flatMap((folder) =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.css'))
    .map((file) => ({ file, css: readFileSync(join(folder, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '') })),
);

/** The z-index of every rule that styles an element with `className`, with where it was set. */
function layers(className: string, sheets = stylesheets): { where: string; z: number }[] {
  // The class on the selector's last part, so `.sheet .wb-x-title` and `.wb-x > p` don't count.
  const subject = new RegExp(`\\.${className}(?![\\w-])[^\\s>+~]*$`);
  return sheets.flatMap(({ file, css }) =>
    [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) => {
      const z = /(?:^|;)\s*z-index:\s*([^;]+)/.exec(body);
      if (!z || !selectors.split(',').some((selector) => subject.test(selector.trim()))) return [];
      return [{ where: `${file}: ${selectors.trim()}`, z: Number(z[1].replace('!important', '').trim()) }];
    })
  );
}

const agentWindow = Math.max(
  ...layers(
    'wb-agent-window',
    stylesheets.filter(({ file }) => file.endsWith('agentButton.css'))
  ).map(({ z }) => z)
);

describe('sheet layers', () => {
  it('finds the agent window’s layer', () => {
    expect(Number.isInteger(agentWindow)).toBe(true);
  });

  // The side panels' scrims sit below the button on purpose, so they aren't listed.
  it.each(['wb-sheet-backdrop', 'wb-settings-sheet-scrim'])('.%s always sits above the agent window', (className) => {
    const found = layers(className);
    expect(found.length).toBeGreaterThan(0);
    // A value that isn't a plain number reads as NaN and is reported too.
    expect(found.filter(({ z }) => !(z > agentWindow))).toEqual([]);
  });
});
