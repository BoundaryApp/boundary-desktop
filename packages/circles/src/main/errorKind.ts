/**
 * An error's class and code, never its message, which can quote data (for fetch, a URL). The code
 * is the error's own (Node and Holepunch errors) or else its cause's (fetch).
 */
export function errorName(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const { code, cause } = err as Error & { code?: unknown; cause?: { code?: unknown } };
  const found = typeof code === 'string' ? code : typeof cause?.code === 'string' ? cause.code : undefined;
  return [err.name, found].filter(Boolean).join(':');
}

/**
 * The message of a thrown value, for showing to the user or logging where content is allowed.
 * With `fallback`, a value that isn't an Error, or an Error with an empty message, gives the
 * fallback instead of `String(err)`. Kept in step with src/shared/utils/errorText.ts, which
 * packages/circles can't import.
 */
export function errorText(err: unknown, fallback?: string): string {
  if (fallback === undefined) return err instanceof Error ? err.message : String(err);
  return err instanceof Error && err.message ? err.message : fallback;
}
