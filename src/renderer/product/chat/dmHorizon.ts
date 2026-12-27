import type { HermesHistoryWindow } from '../../../shared/types/hermesChat';
import { formatTokenCount } from '../../../shared/utils/format';

interface RowMessage {
  metadata?: { custom?: Record<string, unknown> };
}

export interface HorizonPlacement {
  /** Index of the first message the next reply sees; the line goes above it. */
  index: number;
  window: HermesHistoryWindow & { budget: number };
}

const rowIdOf = (message: RowMessage): number | null => {
  const id = message.metadata?.custom?.rowId;
  return typeof id === 'number' ? id : null;
};

/**
 * Each message's row id, in thread order, as one string (empty for a message with none yet),
 * for a store selector that stays equal while a reply streams.
 */
export function rowIdsKey(messages: readonly RowMessage[]): string {
  return messages.map((message) => rowIdOf(message) ?? '').join(',');
}

const parseRowIds = (key: string): (number | null)[] =>
  key === '' ? [] : key.split(',').map((id) => (id === '' ? null : Number(id)));

/**
 * Where the DM context horizon goes (chat types Phase 7b). The stack reports the cut and
 * desktop never estimates it. Draw only when there is a budget and the cut drops or
 * summarises something: the summary flag is set, or the first included row isn't the
 * thread's first row. Nothing is drawn when that row isn't loaded. `rowIds` is the thread's
 * `rowIdsKey`.
 */
export function horizonPlacement(
  window: HermesHistoryWindow | null | undefined,
  rowIds: string
): HorizonPlacement | null {
  if (!window || window.budget == null || window.firstRowId == null) return null;
  const ids = parseRowIds(rowIds);
  const index = ids.indexOf(window.firstRowId);
  if (index < 0) return null;
  const firstRow = ids.find((id) => id != null);
  if (!window.summarised && firstRow === window.firstRowId) return null;
  return { index, window: { ...window, budget: window.budget } };
}

/** The line's words: what the agent sees, and how much of the budget it uses. */
export function horizonLabel(agentName: string, window: HermesHistoryWindow & { budget: number }): string {
  const lead = window.summarised
    ? `Earlier messages are summarised for ${agentName}`
    : `${agentName}’s next reply sees from here down`;
  const used =
    window.tokens != null
      ? ` · about ${formatTokenCount(window.tokens)} of ${formatTokenCount(window.budget)} tokens`
      : '';
  return `${lead}${used}`;
}
