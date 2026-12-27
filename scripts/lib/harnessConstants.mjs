/**
 * Values the ui-screenshot harness and the scripts that drive it (ui-screenshot, agent-window,
 * release-notes-shots) must agree on.
 */

/** The page clock's fixed moment, so relative times read the same on every run. */
export const NOW = Date.parse('2026-11-09T10:30:00Z');

/** A common laptop window. */
export const VIEWPORT = { width: 1440, height: 900 };

/** The last line of the harness's made-up reply: once it shows, the chat has loaded. */
export const LAST_LINE = 'Want me to post it in #volunteers?';
