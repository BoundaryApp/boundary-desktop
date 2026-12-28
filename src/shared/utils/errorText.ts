/**
 * The message of a thrown value, for showing to the user or logging where content is allowed.
 * With `fallback`, a value that isn't an Error, or an Error with an empty message, gives the
 * fallback instead of `String(error)`.
 */
export function errorText(error: unknown, fallback?: string): string {
  if (fallback === undefined) return error instanceof Error ? error.message : String(error);
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * The class name of a thrown value (`typeof` for a non-Error), for logs that must stay
 * content-free: a message can quote a URL, a path or what someone wrote.
 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** The name and code of a thrown value, for logs that must stay content-free like `errorName`'s. */
export function errorIdentity(error: unknown): { errorName?: string; errorCode?: string | number } {
  if (error == null || typeof error !== 'object') return {};
  const err = error as { name?: unknown; code?: unknown };
  return {
    ...(typeof err.name === 'string' ? { errorName: err.name } : {}),
    ...(typeof err.code === 'string' || typeof err.code === 'number' ? { errorCode: err.code } : {}),
  };
}
