import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHarness } from '../../scripts/lib/harnessRun.mjs';
import type { serveHarness } from '../../scripts/lib/serveHarness.mjs';

/** A stand-in Playwright page: `throwInPage` calls its pageerror listeners, as a harness that throws would. */
function fakePage() {
  const listeners: Array<(error: Error) => void> = [];
  return {
    on: (event: string, listener: (error: Error) => void) => {
      if (event === 'pageerror') listeners.push(listener);
    },
    throwInPage: (error: Error) => listeners.forEach((listener) => listener(error)),
  };
}

function fakeServe() {
  const pages: ReturnType<typeof fakePage>[] = [];
  const newPage = vi.fn(async () => {
    const page = fakePage();
    pages.push(page);
    return page;
  });
  const close = vi.fn(async () => undefined);
  const serve = vi.fn(async (options: { outDir: string }) => {
    void options;
    return { url: 'http://harness.test/', browser: { newPage }, close };
  });
  // The fake browser has only what runHarness uses.
  return { serve, serveFn: serve as unknown as typeof serveHarness, newPage, close, pages };
}

describe('runHarness', () => {
  let exitCode: typeof process.exitCode;
  beforeEach(() => {
    exitCode = process.exitCode;
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  it('fails a run whose harness throws, though every measurement is clean', async () => {
    // sheet-layout and startup-layout used to only log page errors, so this run passed.
    const serve = fakeServe();
    const result = await runHarness({ root: '/harness', name: 'harness-run-test', out: false, serveFn: serve.serveFn }, async ({ newPage, report }) => {
      const page = (await newPage({}, 'state')) as unknown as ReturnType<typeof fakePage>;
      page.throwInPage(new Error('boom'));
      report('state', []);
    });
    expect(result.failed).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('state: page error: '));
    expect(serve.close).toHaveBeenCalledOnce();
  });

  it('only warns on a page error with pageErrors: warn', async () => {
    const serve = fakeServe();
    const result = await runHarness(
      { root: '/harness', name: 'harness-run-test', out: false, pageErrors: 'warn', serveFn: serve.serveFn },
      async ({ newPage }) => {
        const page = (await newPage()) as unknown as ReturnType<typeof fakePage>;
        page.throwInPage(new Error('boom'));
      }
    );
    expect(result.failed).toBe(false);
    expect(process.exitCode).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('dark: page error: '));
  });

  it('runs the body once per theme, with the page options, and fails on a reported problem', async () => {
    const serve = fakeServe();
    const themes: string[] = [];
    const result = await runHarness(
      { root: '/harness', name: 'harness-run-test', out: false, pageOptions: { reducedMotion: 'reduce' }, serveFn: serve.serveFn },
      async ({ theme, newPage, report }) => {
        themes.push(theme);
        await newPage({ viewport: { width: 320, height: 720 } });
        report(theme, theme === 'light' ? ['too wide'] : []);
      }
    );
    expect(themes).toEqual(['dark', 'light']);
    expect(serve.newPage).toHaveBeenCalledWith({ reducedMotion: 'reduce', viewport: { width: 320, height: 720 } });
    expect(result.failed).toBe(true);
    expect(console.log).toHaveBeenCalledWith('light: FAIL');
    expect(console.log).toHaveBeenCalledWith('  too wide');
  });

  it('closes the browser and removes the build when the body throws', async () => {
    const serve = fakeServe();
    let siteDir = '';
    serve.serve.mockImplementation(async (options: { outDir: string }) => {
      siteDir = options.outDir;
      return { url: 'http://harness.test/', browser: { newPage: serve.newPage }, close: serve.close };
    });
    await expect(
      runHarness({ root: '/harness', name: 'harness-run-test', out: false, serveFn: serve.serveFn }, async () => {
        throw new Error('selector never showed');
      })
    ).rejects.toThrow('selector never showed');
    expect(serve.close).toHaveBeenCalledOnce();
    expect(siteDir).not.toBe('');
    expect(existsSync(siteDir)).toBe(false);
  });
});
