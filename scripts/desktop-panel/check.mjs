/**
 * ADR 0058 §14: prompts that fit 384 pixels are answered in the desktop agent panel. Opens the
 * panel of the ui-screenshot harness (made-up data) at its usual size, 384 by 520, in headless
 * Chromium and both themes, and sends it each kind of request with a card there, with the
 * composer's access chip off and on. Fails if:
 *
 * - anything in the panel is wider than its box, other than text cut short with an ellipsis
 * - a button on the card can't be scrolled into view and pressed, or, once **Always allow** is
 *   pressed, a button on its confirmation can't
 * - a control in the composer's bottom row is covered or cut off
 *
 * Run with `bun run check:desktop-panel`; screenshots land in a temp folder it prints.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LAST_LINE } from '../lib/harnessConstants.mjs';
import { runHarness } from '../lib/harnessRun.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'ui-screenshot');
const SIZE = { width: 384, height: 520 };

const site = 'a-rather-long-subdomain-name.example.com';
const origin = `https://${site}`;
const name = 'EXAMPLE_API_KEY';
const credential = (kind, fields) => ['onChatCredentialRequest', { rpcRequestId: `r-${kind}`, kind, ...fields }];
const REQUESTS = {
  none: null,
  approval: [
    'onChatApproval',
    {
      rpcRequestId: 'r-approval',
      approvalRequestId: '',
      toolName: 'terminal',
      command: `echo ${origin}`,
      choices: ['once', 'session', 'always', 'deny'],
      allowSession: true,
      allowPermanent: true,
    },
  ],
  secret: credential('secret', { envVar: name, prompt: `A key for ${site}, used by one tool.`, keysHere: true, helpHost: site }),
  'save-login': credential('vault.save_login', { origin, site }),
  'create-login': credential('vault.create_login', { origin, site, identifier: 'test@example.com' }),
  'capture-secret': credential('vault.capture_secret', { origin, site, name, destination: 'env' }),
};

/** Runs in the panel; returns one line per problem. */
const measure = () => {
  const problems = [];
  const label = (el) => `${el.tagName.toLowerCase()}${[...el.classList].map((c) => `.${c}`).join('')}`;
  const panel = document.querySelector('.wb-desktop-panel');
  for (const el of [panel, ...panel.querySelectorAll('*')]) {
    // A field scrolls its own text, and the run button's ring is drawn outside it.
    if (el.matches('input, textarea, .wb-run')) continue;
    if (['hidden', 'clip'].includes(getComputedStyle(el).overflowX)) continue;
    const over = el.scrollWidth - el.clientWidth;
    if (over > 0 && el.clientWidth > 0) problems.push(`${label(el)} is ${over}px wider than its box`);
  }
  const press = (el, where) => {
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    const what = `"${(el.textContent || el.getAttribute('aria-label') || '').trim()}" ${where}`;
    if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) {
      problems.push(`${what} is outside the panel (${Math.round(r.top)}-${Math.round(r.bottom)} of ${innerHeight})`);
      return;
    }
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    if (!hit || !el.contains(hit)) problems.push(`${what} is covered${hit ? ` by ${label(hit)}` : ''}`);
  };
  const confirm = document.querySelector('.wb-approve-confirm');
  for (const el of (confirm ?? document).querySelectorAll(confirm ? 'button' : '.wb-approve button')) press(el, 'on the card');
  if (!confirm) for (const el of document.querySelectorAll('.wb-cluster .wb-chip, .wb-cluster .wb-toggle')) press(el, 'in the composer');
  return problems;
};

await runHarness(
  { root, name: 'desktop-panel', pageOptions: { reducedMotion: 'reduce' }, serve: { build: { chunkSizeWarningLimit: 100000 } } },
  async ({ url, theme, outDir, newPage, report }) => {
    const check = async (kind, access) => {
      const state = `${theme} ${kind}${access ? ' with the access chip' : ''}`;
      const page = await newPage({ viewport: { width: 1200, height: 800 } }, state);
      const context = page.context();
      const windowWith = async (selector) => {
        for (let tries = 0; tries < 100; tries += 1) {
          for (const one of context.pages()) if (one !== page && (await one.locator(selector).count())) return one;
          await page.waitForTimeout(50);
        }
        throw new Error(`${state}: no window with ${selector}`);
      };
      await page.goto(`${url}?view=services&desktop=1${access ? '&access=1' : ''}&theme=${theme}`);
      await (await windowWith('.wb-desktop-button')).locator('.wb-desktop-button').click();
      const panel = await windowWith('.wb-desktop-panel');
      await panel.setViewportSize(SIZE);
      await panel.getByText(LAST_LINE).waitFor();
      if (access) await panel.locator('.wb-cluster').getByText(/Standard/).waitFor();
      const request = REQUESTS[kind];
      if (request) {
        const sessionId = await panel.locator('[data-chat]').first().getAttribute('data-chat');
        await page.evaluate(([event, detail]) => window.harnessEmit(event, detail), [request[0], { ...request[1], sessionId }]);
        await panel.locator('.wb-approve').waitFor();
      }
      const shoot = (suffix = '') => panel.screenshot({ path: path.join(outDir, `${state.replaceAll(' ', '-')}${suffix}.png`) });
      await shoot();
      report(state, await panel.evaluate(measure));
      if (kind === 'approval') {
        await panel.locator('.wb-approve button.more').click();
        await panel.getByRole('menuitem', { name: /always/i }).click();
        await panel.locator('.wb-approve-confirm').waitFor();
        await shoot('-always');
        report(`${state}, confirming`, await panel.evaluate(measure));
      }
      await context.close();
    };
    // Four pages at a time keeps the run under a minute.
    const cases = Object.keys(REQUESTS).flatMap((kind) => [[kind, false], [kind, true]]);
    for (let i = 0; i < cases.length; i += 4) await Promise.all(cases.slice(i, i + 4).map((one) => check(...one)));
  }
);
