/**
 * The run around a layout check or screenshot script: builds and serves the harness
 * (serveHarness.mjs), calls the script's body once per theme, fails the run on a page error,
 * prints where the screenshots went and sets the exit code.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serveHarness } from './serveHarness.mjs';

/**
 * @typedef {object} HarnessContext
 * @property {string} url The served harness.
 * @property {import('playwright').Browser} browser
 * @property {string} theme The theme this call of the body is for.
 * @property {string | null} outDir Where screenshots go, or null with `out: false`.
 * @property {(options?: import('playwright').BrowserContextOptions, label?: string) => Promise<import('playwright').Page>} newPage
 *   Opens a page with `pageOptions` and the given options, and reports its page errors under
 *   `label` (the theme by default).
 * @property {(message?: string) => void} fail Fails the run, printing the message if given.
 * @property {(state: string, problems: string[]) => void} report Prints `state: ok` or
 *   `state: FAIL` and one line per problem, and fails the run if there are any.
 */

/**
 * @param {object} options
 * @param {string} options.root Folder holding the harness's index.html.
 * @param {string} options.name Prefix for the temp folders.
 * @param {string[]} [options.themes] The body runs once for each, in order.
 * @param {import('playwright').BrowserContextOptions} [options.pageOptions] Options every
 *   `newPage` starts from.
 * @param {string | false} [options.out] Where screenshots go: a folder (created if missing), or
 *   false for a script that writes its files elsewhere. By default a new temp folder.
 * @param {'fail' | 'warn'} [options.pageErrors] Whether a page error fails the run or only warns.
 * @param {Omit<Parameters<typeof serveHarness>[0], 'root' | 'outDir'>} [options.serve] Extra
 *   serveHarness options (`build`, `releaseNotesDir`).
 * @param {typeof serveHarness} [options.serveFn] Stands in for serveHarness in tests.
 * @param {(context: HarnessContext) => Promise<void>} body
 * @returns {Promise<{ failed: boolean, outDir: string | null }>}
 */
export async function runHarness(
  { root, name, themes = ['dark', 'light'], pageOptions = {}, out, pageErrors = 'fail', serve = {}, serveFn = serveHarness },
  body
) {
  let outDir = null;
  if (typeof out === 'string') {
    outDir = path.resolve(out);
    mkdirSync(outDir, { recursive: true });
  } else if (out !== false) {
    outDir = mkdtempSync(path.join(tmpdir(), `${name}-`));
  }
  const siteDir = mkdtempSync(path.join(tmpdir(), `${name}-site-`));

  let failed = false;
  const fail = (message) => {
    failed = true;
    if (message) console.log(message);
  };
  const report = (state, problems) => {
    console.log(`${state}: ${problems.length ? 'FAIL' : 'ok'}`);
    for (const line of problems) console.log(`  ${line}`);
    if (problems.length) failed = true;
  };

  try {
    const { url, browser, close } = await serveFn({ ...serve, root, outDir: siteDir });
    try {
      for (const theme of themes) {
        const newPage = async (options = {}, label = theme) => {
          const page = await browser.newPage({ ...pageOptions, ...options });
          page.on('pageerror', (error) => {
            const line = `  ${label}: page error: ${error.stack ?? error.message}`;
            if (pageErrors === 'warn') console.warn(line);
            else fail(line);
          });
          return page;
        };
        await body({ url, browser, theme, outDir, newPage, fail, report });
      }
    } finally {
      await close();
    }
  } finally {
    rmSync(siteDir, { recursive: true, force: true });
    if (outDir) console.log(`Screenshots: ${outDir}`);
  }
  process.exitCode = failed ? 1 : 0;
  return { failed, outDir };
}
