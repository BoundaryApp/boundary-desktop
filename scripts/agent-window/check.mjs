/**
 * Agent window spec decision 11 and acceptance criterion 10: opens the agent window over the
 * Circles screen of the ui-screenshot harness (the whole shell, from made-up data) in headless
 * Chromium, in both themes, on macOS and other platforms, with the button at bottom right and
 * top left. Fails if:
 *
 * - at 640 or 400 pixels wide the window isn't a sheet against the button's side of the content
 *   area, from under the title row (macOS) or the top (others) to the bottom
 * - the sheet isn't 384 pixels wide at 640, or the content area's full width at 400
 * - at 900 pixels wide it is a sheet
 * - the page scrolls sideways, or anything in the window passes its right edge without a
 *   scroll container inside the window to hold it
 * - any text, control or bordered box in the window (the bar, the picker row, the thread's
 *   replies and cards, the files line, the message actions, the composer) comes closer than
 *   12 pixels (--space-3) to the window's left or right edge
 *
 * Run with `bun run check:agent-window`; screenshots land in a temp folder it prints.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveHarness } from '../lib/serveHarness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'ui-screenshot');
const outDir = mkdtempSync(path.join(tmpdir(), 'agent-window-'));
/** The last line of the harness's made-up reply: once it shows, the chat has loaded. */
const LAST_LINE = 'Want me to post it in #volunteers?';
const WIDTHS = [640, 400, 900];
const SPOTS = { 'bottom-right': { edge: 'bottom', along: 1 }, 'top-left': { edge: 'top', along: 0 } };
const PLATFORMS = ['darwin', 'linux'];
/** The inset the bar, the picker row and the thread share: --space-3. */
const INSET = 12;

const { url, browser, close } = await serveHarness({
  root,
  outDir: path.join(outDir, 'site'),
  build: { chunkSizeWarningLimit: 100_000 },
});

/** Runs in the page; returns one line per problem. */
const measure = ({ width, side, inset }) => {
  const problems = [];
  const win = document.querySelector('.wb-agent-window');
  if (!win) return ['the window did not open'];
  const area = win.parentElement.getBoundingClientRect();
  const box = win.getBoundingClientRect();
  const near = (a, b) => Math.abs(a - b) < 0.5;
  const sheet = win.classList.contains('is-sheet');
  if (width >= 720) {
    if (sheet) problems.push('is a sheet at 720 pixels or wider');
  } else {
    if (!sheet) problems.push('is not a sheet below 720 pixels');
    const top = document.documentElement.dataset.platform === 'darwin' ? area.top + 42 : area.top;
    if (!near(box.top, top)) problems.push(`top is ${box.top.toFixed(1)}, not ${top.toFixed(1)}`);
    if (!near(box.bottom, area.bottom)) problems.push(`bottom is ${box.bottom.toFixed(1)}, not ${area.bottom.toFixed(1)}`);
    const expected = width < 420 ? area.width : 384;
    if (!near(box.width, expected)) problems.push(`is ${box.width.toFixed(1)}px wide, not ${expected.toFixed(1)}`);
    if (side === 'left' && !near(box.left, area.left)) problems.push(`left is ${box.left.toFixed(1)}, not the area's ${area.left.toFixed(1)}`);
    if (side === 'right' && !near(box.right, area.right)) problems.push(`right is ${box.right.toFixed(1)}, not the area's ${area.right.toFixed(1)}`);
  }
  const view = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > view) problems.push(`the page scrolls sideways (${document.documentElement.scrollWidth} > ${view})`);
  if (box.left < -0.5 || box.right > view + 0.5) problems.push(`passes the viewport (${Math.round(box.left)}-${Math.round(box.right)} of ${view})`);
  const scrolls = (el) => {
    for (let up = el.parentElement; up && up !== win; up = up.parentElement) {
      if (getComputedStyle(up).overflowX !== 'visible') return true;
    }
    return false;
  };
  const wide = [...win.querySelectorAll('*')]
    .filter((el) => el.getBoundingClientRect().right > box.right + 0.5 && !scrolls(el))
    .map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}`);
  for (const el of [...new Set(wide)].slice(0, 5)) problems.push(`${el} passes the window's right edge`);

  // Content inset: text, controls and bordered boxes keep `inset` pixels from the window's
  // sides. Full-width blocks that only pad their content (the bar, the log) don't count.
  const name = (el) => `${el.tagName.toLowerCase()}${[...el.classList].map((c) => `.${c}`).join('')}`;
  const shown = (r) => r.width > 0 && r.height > 0;
  const tight = new Map();
  const note = (el, r) => {
    const gap = Math.min(r.left - box.left, box.right - r.right);
    if (gap < inset - 0.5 && !tight.has(name(el))) tight.set(name(el), gap);
  };
  const walker = document.createTreeWalker(win, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent.trim() || node.parentElement.closest('select, textarea')) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) if (shown(r)) note(node.parentElement, r);
  }
  for (const el of win.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (!shown(r)) continue;
    const style = getComputedStyle(el);
    const control = el.matches('button, input, select, textarea, img, svg, [role="button"]');
    const bordered = parseFloat(style.borderLeftWidth) > 0 || parseFloat(style.borderRightWidth) > 0;
    if (el !== win && (control || bordered)) note(el, r);
  }
  for (const [el, gap] of [...tight].slice(0, 6)) problems.push(`${el} is ${gap.toFixed(1)}px from the window's side, under ${inset}`);
  return problems;
};

let failed = false;
try {
  for (const theme of ['dark', 'light']) {
    for (const platform of PLATFORMS) {
      for (const [spotName, spot] of Object.entries(SPOTS)) {
        for (const width of WIDTHS) {
          const state = `${width}-${spotName}-${platform}-${theme}`;
          const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
          page.on('pageerror', (error) => {
            failed = true;
            console.log(`  ${state}: page error: ${error.message}`);
          });
          await page.addInitScript(
            ([at, os]) => {
              window.localStorage.setItem('boundary:agent-button', JSON.stringify(at));
              document.addEventListener('DOMContentLoaded', () => {
                document.documentElement.dataset.platform = os;
              });
            },
            [spot, platform]
          );
          await page.goto(`${url}?view=circles&theme=${theme}`);
          await page.locator('button.wb-agent-button').click();
          await page.waitForSelector('.wb-agent-window');
          await page.getByText(LAST_LINE).waitFor();
          const side = spot.edge === 'top' || spot.edge === 'bottom' ? (spot.along > 0.5 ? 'right' : 'left') : spot.edge;
          const problems = await page.evaluate(measure, { width, side, inset: INSET });
          await page.screenshot({ path: path.join(outDir, `${state}.png`) });
          await page.close();
          console.log(`${state}: ${problems.length ? 'FAIL' : 'ok'}`);
          for (const line of problems) console.log(`  ${line}`);
          if (problems.length) failed = true;
        }
      }
    }
  }
} finally {
  await close();
}
console.log(`Screenshots: ${outDir}`);
process.exitCode = failed ? 1 : 0;
