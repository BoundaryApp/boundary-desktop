import type { CalendarAccountView } from '../../../shared/types/calendars';
import type { macCardState } from './MacCalendarSteps';

export type AccountTone = 'ok' | 'warn' | 'bad' | 'busy';

export interface AccountHealth {
  tone: AccountTone;
  word: string;
}

/**
 * One calendar account's tone and word, shared by the Calendars card and the Services tile.
 * `live` is the Mac helper's answer (`macCardState`); once it has one it stands in for the
 * account's last test. Before that, a rejected Mac account reads "Access off".
 */
export function accountHealth(
  account: Pick<CalendarAccountView, 'provider' | 'lastCheck'>,
  live: ReturnType<typeof macCardState>
): AccountHealth {
  if (live) return { tone: live.tone === 'is-bad' ? 'bad' : 'ok', word: live.pill };
  const status = account.lastCheck?.status;
  if (status === 'rejected') return { tone: 'bad', word: account.provider === 'mac' ? 'Access off' : 'Sign-in failed' };
  if (status === 'unreachable') return { tone: 'warn', word: 'Unreachable' };
  return { tone: 'ok', word: 'Connected' };
}

const RANK: Record<AccountTone, number> = { ok: 0, busy: 1, warn: 2, bad: 3 };

/** The worst health in the list (`bad > warn > busy > ok`), the first one on a tie; null when empty. */
export function worstHealth(list: AccountHealth[]): AccountHealth | null {
  return list.reduce<AccountHealth | null>((worst, h) => (!worst || RANK[h.tone] > RANK[worst.tone] ? h : worst), null);
}
