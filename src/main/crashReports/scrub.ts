/**
 * What `beforeSend` does to every crash report. The main bundle is one file, so a frame can't
 * say which module threw; every message is scrubbed the same way instead.
 */

interface ScrubbableFrame {
  filename?: string;
  abs_path?: string;
  [key: string]: unknown;
}

interface ScrubbableException {
  type?: string;
  value?: string;
  stacktrace?: { frames?: ScrubbableFrame[]; [key: string]: unknown };
  [key: string]: unknown;
}

/** The parts of a Sentry event the scrubber reads or removes. */
export interface ScrubbableEvent {
  message?: string;
  exception?: { values?: ScrubbableException[]; [key: string]: unknown };
  user?: unknown;
  extra?: unknown;
  breadcrumbs?: unknown;
  request?: unknown;
  contexts?: Record<string, unknown>;
  tags?: unknown;
  [key: string]: unknown;
}

const MAX_MESSAGE = 200;

/** Contexts the SDK fills with platform facts. Everything else is dropped. */
const KEPT_CONTEXTS = new Set(['os', 'app', 'runtime', 'device']);

// An apostrophe inside a word ("can't") doesn't open a quote.
const QUOTED = /"[^"]*"|(?<!\w)'[^']*'|`[^`]*`|“[^”]*”/g;

function replaceHome(text: string, home: string): string {
  return home ? text.split(home).join('~') : text;
}

/** Home folder to `~`, quoted spans to `[…]`, then cut to 200 characters. */
export function scrubMessage(text: string, home: string): string {
  const scrubbed = replaceHome(text, home).replace(QUOTED, '[…]');
  return scrubbed.length > MAX_MESSAGE ? `${scrubbed.slice(0, MAX_MESSAGE)}…` : scrubbed;
}

function scrubFrame(frame: ScrubbableFrame, home: string): ScrubbableFrame {
  const out = { ...frame };
  delete out.vars;
  if (typeof out.filename === 'string') out.filename = replaceHome(out.filename, home);
  if (typeof out.abs_path === 'string') out.abs_path = replaceHome(out.abs_path, home);
  return out;
}

function scrubException(exception: ScrubbableException, home: string): ScrubbableException {
  const out = { ...exception };
  if (typeof out.value === 'string') out.value = scrubMessage(out.value, home);
  if (out.stacktrace?.frames) {
    out.stacktrace = { ...out.stacktrace, frames: out.stacktrace.frames.map((frame) => scrubFrame(frame, home)) };
  }
  return out;
}

/** A copy of `event` with messages and paths scrubbed and user data removed. */
export function scrubEvent<E extends ScrubbableEvent>(event: E, home: string): E {
  const out: E = { ...event };
  delete out.user;
  delete out.extra;
  delete out.breadcrumbs;
  delete out.request;
  if (typeof out.message === 'string') out.message = scrubMessage(out.message, home);
  if (out.exception?.values) {
    out.exception = { ...out.exception, values: out.exception.values.map((value) => scrubException(value, home)) };
  }
  if (out.contexts) {
    out.contexts = Object.fromEntries(Object.entries(out.contexts).filter(([name]) => KEPT_CONTEXTS.has(name)));
  }
  return out;
}
