import React from 'react';
import type { UndoConflict } from '../../../shared/types/hostBridge';
import { abbreviateHome } from '../../../shared/utils/format';
import { InlineConfirm } from '../../components/ui/inline-confirm';

/**
 * Asks about one path Undo left alone, under the turn's Undo line or a Recent changes row. For
 * something the call created, forcing deletes it. A conflict main won't force offers only "Keep it".
 */
export const HostConflictPrompt: React.FC<{
  conflict: UndoConflict;
  busy: boolean;
  error?: string;
  onKeep: () => void;
  onForce: () => void;
}> = ({ conflict, busy, error, onKeep, onForce }) => {
  const shown = abbreviateHome(conflict.path);
  const created = conflict.op === 'create' || conflict.op === 'create-dir';
  if (!conflict.canForce) {
    return (
      <InlineConfirm label={`Can’t restore ${shown}`} cancelLabel="Keep it" busy={busy} error={error} onCancel={onKeep}>
        {shown}
        {conflict.why === 'moved'
          ? ' is in a folder that moved or changed after this turn, so it can’t be put back.'
          : created
            ? ' holds files added after this turn, so it can’t be deleted.'
            : ' changed after this turn, so it can’t be put back.'}
      </InlineConfirm>
    );
  }
  if (created) {
    return (
      <InlineConfirm
        label={`Delete ${shown}`}
        confirmLabel="Delete anyway"
        cancelLabel="Keep it"
        busy={busy}
        error={error}
        onCancel={onKeep}
        onConfirm={onForce}
      >
        {shown} changed after this turn. Delete it anyway?
      </InlineConfirm>
    );
  }
  return (
    <InlineConfirm
      label={`Restore ${shown}`}
      confirmLabel="Restore anyway"
      cancelLabel="Keep it"
      busy={busy}
      error={error}
      onCancel={onKeep}
      onConfirm={onForce}
    >
      {shown}
      {conflict.why === 'missing' ? ' is gone. ' : ' changed after this turn. '}
      Restore the original anyway?
    </InlineConfirm>
  );
};
