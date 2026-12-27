/** `value` when it is a string, blank or not, else `fallback`. For '' as missing too, use `textOr(value, '') || fallback`. */
export function textOr<F>(value: unknown, fallback: F): string | F {
  return typeof value === 'string' ? value : fallback;
}

/** `value`, untrimmed, when it is a string with more than whitespace in it, else null. */
export function filledText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** `value` when it is a number other than NaN and the infinities, else null. */
export function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
