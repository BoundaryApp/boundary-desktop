// Reading the JSON lines the stack's scripts print (`scripts/lib/json-lines.sh`).

import { isRecord } from '../../../shared/utils/isRecord';

export const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

export const records = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** The line as a JSON object, or null for anything else. */
export function parseJsonObjectLine(line: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(line);
    return isRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}
