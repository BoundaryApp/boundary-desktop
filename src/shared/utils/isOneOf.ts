/** Whether `value` is one of `list`'s items, narrowed to them: the check for an `as const` list. */
export function isOneOf<const T extends readonly unknown[]>(list: T, value: unknown): value is T[number] {
  return list.includes(value);
}
