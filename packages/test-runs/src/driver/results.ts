import type { ExecResult } from '../core';

/** What a driver call or query returns; the runner's `ExecResult`. */
export type DriverResult = ExecResult;

export const succeed = (data: Record<string, unknown> = {}): DriverResult => ({ ok: true, data });
export const fail = (error: string, code?: string): DriverResult => ({ ok: false, error, ...(code ? { code } : {}) });

/** The named string arguments, or the error for the first one that is missing. */
export const strings = <K extends string>(name: string, args: Record<string, unknown>, names: readonly K[]) => {
  const values = {} as Record<K, string>;
  for (const key of names) {
    const value = args[key];
    if (typeof value !== 'string' || value === '') return { error: `${name}: ${key} is missing` } as const;
    values[key] = value;
  }
  return { values } as const;
};

/**
 * The message of a thrown value. The package's one copy of this: it can't import its host's, and
 * every file in the package uses this one.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** The kind of a thrown value, for logs: its class name, never its message. */
export function errorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  return typeof error;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** A clear-leftovers answer; a field that is missing or the wrong type counts as none. */
export function readCleared(data: unknown): { removed: number; failed: string[] } {
  const d = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  const failed = Array.isArray(d.failed) ? d.failed.filter((x): x is string => typeof x === 'string') : [];
  return { removed: count(d.removed), failed };
}
