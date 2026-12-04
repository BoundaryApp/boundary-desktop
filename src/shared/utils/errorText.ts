/** The message of a thrown value, for showing to the user or logging where content is allowed. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The class name of a thrown value (`typeof` for a non-Error), for logs that must stay
 * content-free: a message can quote a URL, a path or what someone wrote.
 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
