/**
 * Runs against a real headless Chromium. The browser cases skip when Playwright's Chromium build
 * isn't installed (`bunx playwright install chromium`), so a machine or CI job without browsers
 * still passes the unit run; the vocabulary case always runs.
 */
import { existsSync } from 'node:fs';
import { chromium, type Browser, type BrowserServer, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseTestPackage, type PackageVocabulary } from '../../core';
import { FIXTURE_VOCABULARY } from '../../core/__tests__/fixtureVocabulary';
import { createPlaywrightPart, PLAYWRIGHT_ACTIONS, PLAYWRIGHT_QUERIES, PLAYWRIGHT_REQUIRED_ARGS } from '..';

const browserInstalled = existsSync(chromium.executablePath());

const PAGE = `<!doctype html>
<html><body>
  <h1>Drafts</h1>
  <label>Title <input name="title" data-testid="title"></label>
  <textarea data-testid="body"></textarea>
  <button onclick="document.querySelector('#status').textContent = 'Published ' + document.querySelector('[name=title]').value">Publish</button>
  <p id="status">Not published</p>
  <ul><li>One</li><li>Two</li><li>Three</li></ul>
  <p id="hidden" hidden>Secret</p>
  <input data-testid="key" onkeydown="if (event.key === 'Enter') document.querySelector('#status').textContent = 'Entered'">
</body></html>`;

const RUN = 'run-1';

describe('Playwright part names', () => {
  it('pass the parser once merged into a host vocabulary', () => {
    const vocabulary: PackageVocabulary = {
      ...FIXTURE_VOCABULARY,
      actions: [...FIXTURE_VOCABULARY.actions, ...PLAYWRIGHT_ACTIONS],
      stateQueries: [...FIXTURE_VOCABULARY.stateQueries, ...PLAYWRIGHT_QUERIES],
      requiredArgs: { ...FIXTURE_VOCABULARY.requiredArgs, ...PLAYWRIGHT_REQUIRED_ARGS },
    };
    const parsed = parseTestPackage(
      {
        format: 'fixture-package/1',
        id: 'ui',
        title: 'UI',
        roles: { bot: { who: 'developer' } },
        logs: [],
        steps: [
          { id: 'open', role: 'bot', action: 'ui.goto', args: { url: '/drafts' } },
          { id: 'type', role: 'bot', action: 'ui.fill', args: { target: 'testid=title', value: 'Hello' } },
          { id: 'go', role: 'bot', action: 'ui.click', args: { target: 'role=button[name="Publish"]' } },
          { id: 'see', role: 'bot', expect: { state: 'ui.text', args: { target: '#status' }, match: { text: 'Published Hello' }, within: '5s' } },
        ],
      },
      vocabulary,
    );
    expect(parsed.ok === false ? parsed.errors : []).toEqual([]);
    const missing = parseTestPackage(
      {
        format: 'fixture-package/1',
        id: 'ui',
        title: 'UI',
        roles: { bot: { who: 'developer' } },
        logs: [],
        steps: [{ id: 'type', role: 'bot', action: 'ui.fill', args: { target: 'testid=title' } }],
      },
      vocabulary,
    );
    expect(missing.ok).toBe(false);
  });
});

describe.skipIf(!browserInstalled)('Playwright part in Chromium', () => {
  let server: BrowserServer;
  let browser: Browser;
  let page: Page;
  let part: ReturnType<typeof createPlaywrightPart>;

  // A launched server can be killed: `browser.close()` takes several seconds on macOS.
  beforeAll(async () => {
    server = await chromium.launchServer();
    browser = await chromium.connect(server.wsEndpoint());
  }, 30_000);
  afterAll(async () => {
    await server?.kill();
  });
  afterEach(async () => {
    await page.close();
  });
  beforeEach(async () => {
    page = await browser.newPage();
    await page.setContent(PAGE);
    part = createPlaywrightPart(page, { timeoutMs: 500 });
  });

  const act = (name: (typeof PLAYWRIGHT_ACTIONS)[number], args: Record<string, unknown>) => part.handlers[name]!(RUN, args);
  const ask = (name: (typeof PLAYWRIGHT_QUERIES)[number], args: Record<string, unknown>) => part.queries[name]!(RUN, args);

  it('fills a field, then reads its value back', async () => {
    await expect(act('ui.fill', { target: 'testid=title', value: 'Hello' })).resolves.toEqual({ ok: true, data: {} });
    await expect(ask('ui.text', { target: 'testid=title' })).resolves.toEqual({ ok: true, data: { text: 'Hello' } });
  });

  it('reads a field’s value as filled, spaces and all', async () => {
    await act('ui.fill', { target: 'testid=title', value: '  x ' });
    await expect(ask('ui.text', { target: 'testid=title' })).resolves.toEqual({ ok: true, data: { text: '  x ' } });
  });

  it('clicks by role and name, and reads an element’s text', async () => {
    await act('ui.fill', { target: 'testid=title', value: 'Hello' });
    await expect(act('ui.click', { target: 'role=button[name="Publish"]' })).resolves.toMatchObject({ ok: true });
    await expect(ask('ui.text', { target: '#status' })).resolves.toEqual({ ok: true, data: { text: 'Published Hello' } });
  });

  it('fails a click on a missing target with not-found', async () => {
    await expect(act('ui.click', { target: 'text=Nowhere' })).resolves.toMatchObject({ ok: false, code: 'not-found' });
    await expect(ask('ui.text', { target: '#nowhere' })).resolves.toMatchObject({ ok: false, code: 'not-found' });
  });

  it('fails a wait for a hidden element with timeout', async () => {
    await expect(act('ui.wait-for', { target: '#hidden' })).resolves.toMatchObject({ ok: false, code: 'timeout' });
    await expect(act('ui.wait-for', { target: 'text=Drafts' })).resolves.toMatchObject({ ok: true });
  });

  it('counts, checks visibility and presses keys', async () => {
    await expect(ask('ui.count', { target: 'li' })).resolves.toEqual({ ok: true, data: { count: 3 } });
    await expect(ask('ui.count', { target: '.none' })).resolves.toEqual({ ok: true, data: { count: 0 } });
    await expect(ask('ui.visible', { target: '#hidden' })).resolves.toEqual({ ok: true, data: { visible: false } });
    await expect(ask('ui.visible', { target: 'role=heading[name="Drafts"]' })).resolves.toEqual({ ok: true, data: { visible: true } });
    await expect(act('ui.press', { target: 'testid=key', key: 'Enter' })).resolves.toMatchObject({ ok: true });
    await expect(ask('ui.text', { target: '#status' })).resolves.toEqual({ ok: true, data: { text: 'Entered' } });
  });

  it('goes to a URL, against baseUrl when it is relative, and reports the page URL', async () => {
    const html = encodeURIComponent('<p>Hi</p>');
    await expect(act('ui.goto', { url: `data:text/html,${html}` })).resolves.toMatchObject({ ok: true });
    await expect(ask('ui.url', {})).resolves.toEqual({ ok: true, data: { url: `data:text/html,${html}` } });
    const based = createPlaywrightPart(page, { baseUrl: 'http://127.0.0.1:9/app/', timeoutMs: 500 });
    const result = await based.handlers['ui.goto']!(RUN, { url: 'drafts' });
    // Nothing listens on port 9: the navigation fails, but it was made to the resolved URL.
    expect(result).toMatchObject({ ok: false });
    expect(result.ok === false && result.error).toContain('http://127.0.0.1:9/app/drafts');
  });

  it('refuses a step with a missing argument', async () => {
    await expect(act('ui.fill', { target: 'testid=title' })).resolves.toMatchObject({ ok: false, error: 'ui.fill: value is missing' });
  });
});
