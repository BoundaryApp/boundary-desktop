/**
 * A driver part that plays a role through a Playwright page: an automated role beside human
 * testers, or a host testing its own window. A host merges these names into its vocabulary and
 * the part into its driver.
 *
 * `target` is `role=button[name="Publish"]`, `text=…`, `testid=…` or a CSS selector. Failures
 * carry code `not-found` (nothing matched in time) or `timeout` (it matched, but the action or
 * wait didn't finish in time), so `refused` steps can match them.
 *
 * Playwright is an optional peer dependency, used here for types only: the host passes a page.
 */
import type { Locator, Page } from 'playwright-core';
import { errorText, fail, strings, succeed, type DriverHandler, type DriverPart, type DriverResult } from '../driver';

export const PLAYWRIGHT_ACTIONS = ['ui.goto', 'ui.click', 'ui.fill', 'ui.press', 'ui.wait-for'] as const;
export const PLAYWRIGHT_QUERIES = ['ui.text', 'ui.visible', 'ui.count', 'ui.url'] as const;

export type PlaywrightAction = (typeof PLAYWRIGHT_ACTIONS)[number];
export type PlaywrightQuery = (typeof PLAYWRIGHT_QUERIES)[number];

export const PLAYWRIGHT_REQUIRED_ARGS: Record<string, readonly string[]> = {
  'ui.goto': ['url'],
  'ui.click': ['target'],
  'ui.fill': ['target', 'value'],
  'ui.press': ['target', 'key'],
  'ui.wait-for': ['target'],
  'ui.text': ['target'],
  'ui.visible': ['target'],
  'ui.count': ['target'],
};

export interface PlaywrightPartOptions {
  /** Relative `ui.goto` URLs resolve against it. */
  baseUrl?: string;
  /** How long a target may take to appear, and an action to finish. Default 10 s. */
  timeoutMs?: number;
}

const ROLE_TARGET = /^role=([a-z]+)(?:\[name=(?:"([^"]*)"|'([^']*)')\])?$/;

/** The locator a step's `target` names. */
function locate(page: Page, target: string): Locator {
  const role = ROLE_TARGET.exec(target);
  if (role) {
    const name = role[2] ?? role[3];
    return page.getByRole(role[1] as Parameters<Page['getByRole']>[0], name === undefined ? {} : { name, exact: true });
  }
  if (target.startsWith('text=')) return page.getByText(target.slice('text='.length));
  if (target.startsWith('testid=')) return page.getByTestId(target.slice('testid='.length));
  return page.locator(target);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

export function createPlaywrightPart(page: Page, o: PlaywrightPartOptions = {}): DriverPart<PlaywrightAction, PlaywrightQuery> {
  const timeout = o.timeoutMs ?? 10_000;

  /** Runs `work` on the step's target once it is attached; codes the failures. */
  const onTarget =
    (name: string, extra: readonly string[], work: (target: Locator, args: Record<string, string>) => Promise<DriverResult>): DriverHandler =>
    async (_run, args) => {
      const got = strings(name, args, ['target', ...extra]);
      if ('error' in got) return fail(got.error);
      const target = locate(page, got.values.target).first();
      try {
        await target.waitFor({ state: 'attached', timeout });
      } catch (error) {
        if (isTimeout(error)) return fail(`${name}: nothing matches ${got.values.target}`, 'not-found');
        return fail(`${name}: ${errorText(error)}`);
      }
      try {
        return await work(target, got.values);
      } catch (error) {
        if (isTimeout(error)) return fail(`${name}: ${got.values.target} didn’t respond in ${timeout / 1000} s`, 'timeout');
        return fail(`${name}: ${errorText(error)}`);
      }
    };

  return {
    handlers: {
      'ui.goto': async (_run, args) => {
        const got = strings('ui.goto', args, ['url']);
        if ('error' in got) return fail(got.error);
        const url = o.baseUrl === undefined ? got.values.url : new URL(got.values.url, o.baseUrl).href;
        try {
          await page.goto(url, { timeout });
          return succeed();
        } catch (error) {
          if (isTimeout(error)) return fail(`ui.goto: ${url} didn’t load in ${timeout / 1000} s`, 'timeout');
          return fail(`ui.goto: ${errorText(error)}`);
        }
      },
      'ui.click': onTarget('ui.click', [], async (target) => {
        await target.click({ timeout });
        return succeed();
      }),
      'ui.fill': onTarget('ui.fill', ['value'], async (target, args) => {
        await target.fill(args.value, { timeout });
        return succeed();
      }),
      'ui.press': onTarget('ui.press', ['key'], async (target, args) => {
        await target.press(args.key, { timeout });
        return succeed();
      }),
      'ui.wait-for': onTarget('ui.wait-for', [], async (target) => {
        await target.waitFor({ state: 'visible', timeout });
        return succeed();
      }),
    },
    queries: {
      'ui.text': onTarget('ui.text', [], async (target) => {
        // A field's value is what the person typed, spaces included; other text loses the markup's.
        const text = await target.evaluate((el) =>
          el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? el.value : (el.textContent ?? '').trim(),
        );
        return succeed({ text });
      }),
      'ui.visible': async (_run, args) => {
        const got = strings('ui.visible', args, ['target']);
        if ('error' in got) return fail(got.error);
        return succeed({ visible: await locate(page, got.values.target).first().isVisible() });
      },
      'ui.count': async (_run, args) => {
        const got = strings('ui.count', args, ['target']);
        if ('error' in got) return fail(got.error);
        return succeed({ count: await locate(page, got.values.target).count() });
      },
      'ui.url': async () => succeed({ url: page.url() }),
    },
    cleanup: async () => ({ removed: [], failed: [] }),
  };
}
