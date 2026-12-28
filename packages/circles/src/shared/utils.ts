/**
 * Small generic helpers the package keeps its own copy of, since it imports nothing from the
 * app it runs in (ADR 0071 point 11).
 */

/** True for a plain object: not null, not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value` when it is a plain object, else an empty one, so its fields can be read and checked one by one. */
export function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Whether `value` is one of `list`'s items, narrowed to them: the check for an `as const` list. */
export function isOneOf<const T extends readonly unknown[]>(list: T, value: unknown): value is T[number] {
  return list.includes(value);
}

/** The calendar day on this device as `YYYY-MM-DD`, e.g. when daily limits start over. */
export function localDay(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/** `base` and `path` joined with one slash between them. */
export function endpointPath(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/**
 * Runs work one item at a time, in the order it was handed in. A failed item doesn't stop the
 * ones after it; its caller gets the rejection.
 */
export function createSerialQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  // eslint-disable-next-line no-restricted-syntax -- this is the queue the rule points to
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch((): void => undefined);
    return next;
  };
}

export interface SlugifyOptions {
  /** Longest slug kept. Hyphens left at the end by the cut are removed. */
  max?: number;
  /** Returned when the text has no letters or digits. Defaults to ''. */
  fallback?: string;
  /** Drop accents first, so `Café` becomes `cafe` rather than `caf`. */
  stripDiacritics?: boolean;
}

/** Lowercase letters and digits joined by single hyphens. */
export function slugify(text: string, options: SlugifyOptions = {}): string {
  const plain = options.stripDiacritics ? text.normalize('NFKD').replace(/[̀-ͯ]/g, '') : text;
  let slug = plain
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (options.max !== undefined) slug = slug.slice(0, options.max).replace(/-+$/, '');
  return slug || (options.fallback ?? '');
}
