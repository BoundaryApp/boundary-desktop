import React, { useCallback, useEffect, useRef, useState } from 'react';
import { hostRunLabel } from '../../shared/hostRunLabel';
import type { HostChangeEntry, HostChangesListing, UndoConflict } from '../../shared/types/hostBridge';
import { abbreviateHome, formatBytes } from '../../shared/utils/format';
import { Button } from '../components/ui/button';
import { useSheetAction } from '../components/ui/use-sheet-action';
import { SettingsRow, SettingsSection } from '../components/settings/SettingsSection';
import { requestChatOpen } from './chat/chatOpenRequests';
import { HostConflictPrompt } from './chat/HostConflictPrompt';
import { useBuiltinAgentName } from './useBuiltinAgentName';
import { useHostAccess } from './useHostAccess';
import { THIS_HOST } from './thisHost';

/** Rows shown; older ones are counted in one line. */
const MAX_ROWS = 50;

type Conflict = UndoConflict;

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Boundary's own words for the call, never text the agent wrote. */
function entryLabel(entry: HostChangeEntry): string {
  return entry.tool === 'write_file' ? `Saved ${abbreviateHome(entry.command)}` : hostRunLabel(entry.command, THIS_HOST);
}

function when(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const ChangeRow: React.FC<{ entry: HostChangeEntry; version: number; onChanged: () => void }> = ({
  entry,
  version,
  onChanged,
}) => {
  const { busy, error, run: runAction } = useSheetAction();
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [pending, setPending] = useState(false);
  const label = entryLabel(entry);

  // The ledger changed under us, so a call that was running may be done.
  useEffect(() => {
    setPending(false);
  }, [version]);

  const run = async (force?: string[]): Promise<void> => {
    const result = await runAction(() => window.electronAPI.hostBridge.undoEntry(entry.id, force));
    if (!result) return;
    setPending(Boolean(result.pending));
    setConflicts(result.pending ? [] : result.conflicts);
    onChanged();
  };

  const conflict = conflicts[0];
  const hint = (
    <>
      {[when(entry.at), plural(entry.files.length, 'file', 'files')].filter(Boolean).join(' · ')}
      {' · '}
      {entry.sessionId ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          aria-label={`Open chat for: ${label}`}
          onClick={() => requestChatOpen(entry.sessionId)}
        >
          Open chat
        </Button>
      ) : (
        'Chat not known'
      )}
      <span aria-live="polite">
        {pending ? ' · Still running' : null}
        {error && !conflict ? ` · Couldn’t undo: ${error}` : null}
      </span>
    </>
  );

  return (
    <div data-testid="host-change-row">
      <SettingsRow
        label={label}
        hint={hint}
        details={
          conflict ? (
            <HostConflictPrompt
              conflict={conflict}
              busy={busy}
              error={error ? `Couldn’t undo: ${error}` : undefined}
              onKeep={() => setConflicts(conflicts.slice(1))}
              onForce={() => void run([conflict.path])}
            />
          ) : null
        }
      >
        {entry.undoneAt ? (
          <span aria-live="polite">Undone</span>
        ) : (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-label={`Undo: ${label}`}
            disabled={busy}
            onClick={() => void run()}
          >
            Undo
          </Button>
        )}
      </SettingsRow>
    </div>
  );
};

/**
 * Settings → Computer access → Recent changes (ADR 0077 phase 2, host access spec): every call that
 * changed files and kept originals, newest first, each with Undo. Hidden while the level is Off or
 * the feature flag is off.
 */
export const HostChangesSection: React.FC = () => {
  const agentName = useBuiltinAgentName();
  const [view] = useHostAccess();
  const [listing, setListing] = useState<HostChangesListing | null>(null);
  const [version, setVersion] = useState(0);
  const loadSeq = useRef(0);
  const shown = Boolean(view?.available && view.level !== 'off');

  const load = useCallback((): void => {
    loadSeq.current += 1;
    const seq = loadSeq.current;
    void window.electronAPI.hostBridge
      .listChanges()
      .then((next) => {
        if (seq === loadSeq.current) setListing(next);
      })
      .catch((): void => undefined);
  }, []);

  useEffect(() => {
    if (!shown) {
      loadSeq.current += 1;
      setListing(null);
      return undefined;
    }
    load();
    const off = window.electronAPI.hostBridge.onChanges(() => {
      setVersion((v) => v + 1);
      load();
    });
    return () => {
      loadSeq.current += 1;
      off();
    };
  }, [shown, load]);

  if (!shown || !listing) return null;

  const rows = listing.entries.slice(0, MAX_ROWS);
  const older = listing.entries.length - rows.length;

  return (
    <SettingsSection id="settings-host-changes" className="wb-host-changes" title="Recent changes">
      {listing.entries.length > 0 || listing.copiedBytes > 0 ? (
        <p className="wb-settings-hint">
          {`Originals kept: ${formatBytes(listing.copiedBytes)} of ${formatBytes(listing.capBytes)} copied`}
        </p>
      ) : null}
      {listing.entries.length === 0 ? (
        <p className="wb-settings-hint">
          {`Files ${agentName} changes on ${THIS_HOST} will be listed here, with Undo for 7 days.`}
        </p>
      ) : (
        rows.map((entry) => <ChangeRow key={entry.id} entry={entry} version={version} onChanged={load} />)
      )}
      {older > 0 ? <p className="wb-settings-hint">{plural(older, 'older change', 'older changes')}</p> : null}
    </SettingsSection>
  );
};
