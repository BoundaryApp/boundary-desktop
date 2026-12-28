/** `value` as one single-quoted POSIX shell word: `$`, backticks and `"` stay literal and each `'` becomes `'\''`. */
export function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `value` as one POSIX shell word, left bare when it has only characters no shell treats specially. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : singleQuote(value);
}
