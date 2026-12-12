/** What a redacted secret reads as in logs, errors and the renderer. */
const REDACTED = '«redacted»';

/**
 * Replace every occurrence of each non-empty secret in `text` with `marker` (`«redacted»` unless
 * given). Every length counts: a short secret is still a secret.
 */
export function redactSecrets(
  text: string,
  secrets: Iterable<string | null | undefined>,
  marker: string = REDACTED
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join(marker);
  }
  return out;
}
