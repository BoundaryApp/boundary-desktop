// Reading the JSON lines the stack's scripts print (`scripts/lib/json-lines.sh`).

import type { StackUpgradeMessage, StackUpgradeNeed } from '../../../shared/types/assistantStack';
import { textOr } from '../../../shared/utils/coerce';
import { isRecord } from '../../../shared/utils/isRecord';

export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const records = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** The line as a JSON object, or null for anything else. */
export function parseJsonObjectLine(line: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(line);
    return isRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** The step a `setup` line names and whether it is under way, or null for any other line. */
export function parseSetupStep(raw: Record<string, unknown>): { step: string; status: 'running' | 'done' } | null {
  if (raw.phase !== 'setup' || typeof raw.step !== 'string') return null;
  return raw.status === 'running' || raw.status === 'done' ? { step: raw.step, status: raw.status } : null;
}

const upgradeMessage = (entry: Record<string, unknown>): StackUpgradeMessage => ({
  message: textOr(entry.message, ''),
  version: textOr(entry.version, ''),
});

/** A list of `notices` entries from the upgrade hooks. */
export const parseNotices = (value: unknown): StackUpgradeMessage[] => records(value).map(upgradeMessage);

/**
 * A list of `needs_user` entries from the upgrade hooks. `idOf` reads an entry's id; by default a
 * missing one is ''.
 */
export const parseNeedsUser = (
  value: unknown,
  idOf: (entry: Record<string, unknown>, message: string) => string = (entry) => textOr(entry.id, '')
): StackUpgradeNeed[] =>
  records(value).map((entry) => {
    const message = upgradeMessage(entry);
    return { id: idOf(entry, message.message), ...message };
  });
