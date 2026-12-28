/** The message of a thrown value, for showing to the person. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
