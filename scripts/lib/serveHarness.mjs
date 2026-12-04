/**
 * Builds a harness page (an index.html and its entry in `root`) with Vite, serves the build on a
 * free port and launches headless Chromium, for the layout checks and screenshot scripts.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build, preview } from 'vite';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * @param {object} options
 * @param {string} options.root Folder holding the harness's index.html.
 * @param {string} options.outDir Where the build goes; emptied first.
 * @param {string} [options.releaseNotesDir] What `@release-notes` resolves to (ADR 0059). By
 *   default the empty set, since most harnesses bundle no release notes but the alias still has
 *   to resolve.
 * @param {import('vite').BuildOptions} [options.build] Extra Vite build options, such as `minify`.
 * @returns {Promise<{ url: string, browser: import('playwright').Browser, close: () => Promise<void> }>}
 *   `close` closes the browser and stops the server.
 */
export async function serveHarness({ root, outDir, releaseNotesDir = path.join(repoRoot, 'src', 'release-notes-empty'), build: buildOptions = {} }) {
  await build({
    root,
    configFile: false,
    logLevel: 'warn',
    resolve: { alias: { '@release-notes': releaseNotesDir } },
    plugins: [react(), tailwindcss()],
    define: { __BOUNDARY_APP_NAME__: '"Boundary"', __BOUNDARY_INSTANCE__: '""', global: 'globalThis' },
    build: { ...buildOptions, outDir, emptyOutDir: true },
  });
  const server = await preview({ root, configFile: false, logLevel: 'warn', build: { outDir }, preview: { port: 0 } });
  const browser = await chromium.launch().catch(async (error) => {
    await server.close();
    throw error;
  });
  return {
    url: server.resolvedUrls.local[0],
    browser,
    close: async () => {
      await browser.close();
      await server.close();
    },
  };
}
