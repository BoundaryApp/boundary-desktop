/** Paging for channel and direct message reads: one rule for both services and the renderer. */

/** Messages a read returns when the caller doesn't say, and each page the renderer asks for. */
export const MESSAGE_PAGE_DEFAULT = 50;
/** The most messages one read returns. */
export const MESSAGE_PAGE_MAX = 200;

/**
 * A requested page size as a whole number from 1 to `MESSAGE_PAGE_MAX`. Fractions round down;
 * a missing, NaN or infinite size gets the default.
 */
export function clampPageSize(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return MESSAGE_PAGE_DEFAULT;
  return Math.min(MESSAGE_PAGE_MAX, Math.max(1, Math.floor(limit)));
}
