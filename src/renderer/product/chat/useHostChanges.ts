import { useCallback, useEffect, useState } from 'react';
import type { HostTurnChanges, UndoResult } from '../../../shared/types/hostBridge';

const NO_TURNS: HostTurnChanges[] = [];

/**
 * A chat's host changes by turn, kept current while the ledger or the host access level changes.
 * Empty while host access is unavailable (not macOS, the feature flag off, or level Off): main lists
 * nothing then, so the chat shows no Undo line.
 */
export function useHostChanges(sessionId: string | null): {
  turns: HostTurnChanges[];
  undoTurn: (turnKey: string, force?: string[]) => Promise<UndoResult>;
} {
  const [turns, setTurns] = useState<HostTurnChanges[]>(NO_TURNS);

  useEffect(() => {
    // Another chat's turns must not show under this one while its list loads.
    setTurns(NO_TURNS);
    if (!sessionId) return undefined;
    let live = true;
    const load = (): void => {
      void window.electronAPI.hostBridge
        .listChanges(sessionId)
        .then((listing) => {
          if (live) setTurns(listing.turns.length ? listing.turns : NO_TURNS);
        })
        .catch((error: unknown) => {
          console.warn('[host changes] could not list this chat’s changes:', error);
        });
    };
    load();
    const off = window.electronAPI.hostBridge.onChanges(load);
    // Main lists nothing while host access is unavailable; reload when that changes.
    const offAccess = window.electronAPI.hostBridge.onHostAccess(load);
    return () => {
      live = false;
      off();
      offAccess();
    };
  }, [sessionId]);

  const undoTurn = useCallback(
    (turnKey: string, force?: string[]) => {
      if (!sessionId) return Promise.resolve<UndoResult>({ restored: [], conflicts: [] });
      return window.electronAPI.hostBridge.undoTurn(sessionId, turnKey, force);
    },
    [sessionId]
  );

  return { turns, undoTurn };
}

/**
 * The time to hang a turn's Undo line at, as an ISO string for `placeTranscriptMarks`: just
 * before the user message that follows the turn that contains `endedAt`, so the line sits after
 * the turn's last reply. The renderer doesn't know a turn's request id or end, only its messages.
 * For the last turn it is the newest message's time (the line goes at the end). Null when the
 * line must not show: a call is still running, or the last turn is in flight (`inFlight`).
 *
 * Times: a hydrated message carries Hermes's row stamp (`custom.ts`, from the history row's
 * `timestamp`), a live one the runtime's `createdAt`. Hermes saves the user row before the turn's
 * first tool runs ("Persist the tool-call turn before any tool side effects", `turn_tool_round.py`
 * in v0.23.2) and stamps it with `time.time()` when it writes, so the user row is not later than
 * the turn's first change. Messages with no time are not in `messages`, so they cannot anchor a
 * line. If no user message is at or before `endedAt` (the turn's own row stamped after it), the
 * first user message stands in for the turn's start.
 */
export function turnLineTime(
  turn: HostTurnChanges,
  messages: readonly { role: string; ms: number }[],
  inFlight: boolean
): string | null {
  if (turn.running) return null;
  const end = Date.parse(turn.endedAt);
  if (!Number.isFinite(end)) return null;
  const users = messages.filter((m) => m.role === 'user');
  if (users.length === 0) return null;
  const start = [...users].reverse().find((m) => m.ms <= end) ?? users[0];
  const next = users.find((m) => m.ms > start.ms);
  if (next) return new Date(next.ms - 1).toISOString();
  if (inFlight) return null;
  const newest = messages.reduce((max, m) => Math.max(max, m.ms), end);
  return new Date(newest).toISOString();
}
