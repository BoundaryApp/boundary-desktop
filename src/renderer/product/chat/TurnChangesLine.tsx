import React, { useEffect, useRef, useState } from 'react';
import type { HostTurnChanges, UndoConflict, UndoResult } from '../../../shared/types/hostBridge';
import { Button } from '../../components/ui/button';
import { useSheetAction } from '../../components/ui/use-sheet-action';
import { HostConflictPrompt } from './HostConflictPrompt';

type Conflict = UndoConflict;

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/**
 * Under the reply at the end of a turn that changed files on this Mac: "Changed 3 files · Undo".
 * After Undo it is the marker "Undid 3 changes". Transcript only: nothing here is sent to Hermes
 * (main sends its own note after an Undo).
 */
export const TurnChangesLine: React.FC<{
  turn: HostTurnChanges;
  onUndo: (force?: string[]) => Promise<UndoResult>;
}> = ({ turn, onUndo }) => {
  const { busy, error, run: runAction } = useSheetAction();
  const [restored, setRestored] = useState<string[]>([]);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [finished, setFinished] = useState(false);
  const [pending, setPending] = useState(false);
  const [keptSome, setKeptSome] = useState(false);
  const [declined, setDeclined] = useState<string[]>([]);
  const inFlight = useRef(false);

  // The ledger changed (the call finished, or something was undone): "Still running" is stale.
  useEffect(() => {
    setPending(false);
  }, [turn]);

  const run = async (force?: string[]): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const result = await runAction(() => onUndo(force));
      if (!result) return;
      if (result.pending) {
        setPending(true);
        return;
      }
      setPending(false);
      const all = [...new Set([...restored, ...result.restored])];
      setRestored(all);
      const open = result.conflicts.filter((c) => !declined.includes(c.path));
      setConflicts(open);
      if (open.length === 0 && declined.length === 0) setFinished(true);
      else if (open.length === 0) setKeptSome(true);
    } finally {
      inFlight.current = false;
    }
  };

  if (turn.undoneAt || finished) {
    // The ledger has no count when Undo found everything already as before (a created file deleted).
    const count = turn.undoneCount ?? (finished ? restored.length : 0);
    return (
      <span aria-live="polite">
        {count > 0 ? `Undid ${plural(count, 'change', 'changes')}` : 'Undo changed nothing: the files were already as before'}
      </span>
    );
  }

  const conflict = conflicts[0];
  const partial = keptSome && restored.length > 0 && !conflict;
  return (
    <div aria-live="polite">
      <span>{`Changed ${plural(turn.fileCount, 'file', 'files')}`}</span>
      {' · '}
      <Button type="button" variant="link" size="sm" disabled={busy} onClick={() => void run()}>
        Undo
      </Button>
      {pending ? ' · ' : null}
      {pending ? <span>Still running</span> : null}
      {error ? ' · ' : null}
      {error ? <span>Couldn’t undo</span> : null}
      {conflict ? (
        <HostConflictPrompt
          conflict={conflict}
          busy={busy}
          onKeep={() => {
            setDeclined([...declined, conflict.path]);
            const rest = conflicts.slice(1);
            setConflicts(rest);
            if (rest.length === 0) setKeptSome(true);
          }}
          onForce={() => void run([conflict.path])}
        />
      ) : null}
      {partial ? <span>{` · Put back ${plural(restored.length, 'file', 'files')}, kept the rest`}</span> : null}
    </div>
  );
};
