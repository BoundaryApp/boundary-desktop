import { isEmailSlug } from '../../../shared/emailAccount';
import { isRecord } from '../../../shared/utils/isRecord';

// `addon.sh run email status` (stack v0.3.19, CR 0031 R1): one JSON object from a one-off
// email-indexer container that opens the index read-only. Exit 0 with
// {last_indexed, messages, accounts, skipped}, also before the first pass (last_indexed null);
// exit 4 with {"error": "bad_config" | "index_unreadable", "message": ...} on stdout.

export interface EmailStatus {
  /** End of the last pass that read at least one account (UTC ISO), or null. A pass where every account failed doesn't move it. */
  lastIndexed: string | null;
  /** Messages in the index. */
  messages: number;
  /** Every configured account id: its message count and the code its last pass failed with (4 password, 5 server). */
  accounts: Record<string, { messages: number; failed: 4 | 5 | null }>;
  /** Accounts the renderer leaves out of the config, rendered from the current settings, with the reason. */
  skipped: Record<string, string>;
}

/** Parses the status object; null for an error object or anything that isn't the documented shape. */
export function parseEmailStatus(stdout: string): EmailStatus | null {
  let obj: unknown;
  try {
    obj = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (!isRecord(obj) || 'error' in obj) return null;
  const { last_indexed: raw, messages } = obj;
  const lastIndexed = typeof raw === 'string' && !Number.isNaN(Date.parse(raw)) ? raw : null;
  if (raw !== null && lastIndexed === null) return null;
  if (typeof messages !== 'number' || !isRecord(obj.accounts) || !isRecord(obj.skipped)) return null;

  const accounts: EmailStatus['accounts'] = {};
  for (const [id, entry] of Object.entries(obj.accounts)) {
    if (!isEmailSlug(id) || !isRecord(entry)) continue;
    const failed = entry.failed === 4 || entry.failed === 5 ? entry.failed : null;
    accounts[id] = { messages: typeof entry.messages === 'number' ? entry.messages : 0, failed };
  }
  const skipped: EmailStatus['skipped'] = {};
  for (const [id, reason] of Object.entries(obj.skipped)) {
    if (isEmailSlug(id) && typeof reason === 'string') skipped[id] = reason;
  }
  return { lastIndexed, messages, accounts, skipped };
}

/** The error name from a failed status run's stdout, or null when it printed none. */
export function emailStatusError(stdout: string): string | null {
  try {
    const obj: unknown = JSON.parse(stdout.trim());
    return isRecord(obj) && typeof obj.error === 'string' ? obj.error : null;
  } catch {
    return null;
  }
}
