import React, { useEffect, useState } from 'react';
import type {
  ChatHistoryImportCount,
  ChatHistoryProfileCount,
  ChatHistoryReviewProfile,
  ChatHistoryState,
  ChatHistoryStart,
} from '../../shared/types/chatHistory';
import { errorText } from '../../shared/utils/errorText';
import { joinNames } from '../../shared/utils/format';
import { APP_NAME } from '../../shared/buildIdentity';
import { Callout } from '../components/ui/alert';
import { Button } from '../components/ui/button';
import { Checkbox } from '../components/ui/checkbox';
import { ChoiceRow } from '../components/ui/choice-row';
import { Sheet } from '../components/ui/sheet';
import { SettingsRow, SettingsSection } from '../components/settings/SettingsSection';
import { FILE_MANAGER, THIS_HOST } from './thisHost';

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function profileName(p: { profile: string; label: string | null }): string {
  return p.label ?? p.profile;
}

function ProfileCounts({ profiles }: { profiles: ChatHistoryProfileCount[] }) {
  if (!profiles.length) return null;
  return (
    <ul className="m-0 list-none p-0 text-ui">
      {profiles.map((p) => (
        <li key={p.profile}>
          {profileName(p)}: {plural(p.sessions, 'chat', 'chats')}, {plural(p.messages, 'message', 'messages')}
        </li>
      ))}
    </ul>
  );
}

/** One profile's import result as one line of counts (ADR 0070 §10). */
export function importLine(p: ChatHistoryImportCount): string {
  if (p.missing) {
    return `${profileName(p)}: ${plural(p.sessions, 'chat', 'chats')} not moved, because this install has no such agent. Create it, then import again.`;
  }
  const parts = [`${p.imported.toLocaleString()} imported${p.renamed ? ` (${p.renamed.toLocaleString()} renamed)` : ''}`];
  if (p.skipped) parts.push(`${p.skipped.toLocaleString()} already here`);
  if (p.refused) parts.push(`${p.refused.toLocaleString()} deleted on this install`);
  if (p.tooLarge) parts.push(`${p.tooLarge.toLocaleString()} too large to import`);
  if (p.invalid) parts.push(`${p.invalid.toLocaleString()} unreadable`);
  if (p.failed) parts.push(`${p.failed.toLocaleString()} failed`);
  return `${profileName(p)}: ${parts.join(', ')}`;
}

function ImportCounts({ profiles }: { profiles: ChatHistoryImportCount[] }) {
  if (!profiles.length) return null;
  return (
    <ul className="m-0 list-none p-0 text-ui">
      {profiles.map((p) => (
        <li key={p.profile}>{importLine(p)}</li>
      ))}
    </ul>
  );
}

const sum = (profiles: ChatHistoryImportCount[], key: 'imported' | 'skipped' | 'failed'): number =>
  profiles.reduce((n, p) => n + p[key], 0);

/**
 * Settings → Assistant → Chat history (ADR 0070 §1): **Export history…** writes the stack's
 * export and Boundary's records into a new folder. **Import history…** loads such a folder into
 * this install through the stack (v0.3.17 renames a clashing title instead of failing).
 */
export const ChatHistorySection: React.FC = () => {
  const [state, setState] = useState<ChatHistoryState>({ phase: 'idle' });
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    const api = window.electronAPI?.chatHistory;
    if (!api) return;
    let live = true;
    void api
      .status()
      .then((status) => {
        if (!live) return;
        setState(status.state);
        setUnavailable(status.unavailable);
      })
      .catch((): void => undefined);
    const off = api.onChanged((next) => setState(next));
    return () => {
      live = false;
      off();
    };
  }, []);

  const exporting = state.phase === 'exporting';
  const importing = state.phase === 'importing';
  const busy = exporting || importing || state.phase === 'review' || picking || !!unavailable;

  const start = (run: () => Promise<ChatHistoryStart>): void => {
    setError(null);
    setPicking(true);
    void run()
      .then((result) => {
        if ('error' in result) setError(result.error);
      })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setPicking(false));
  };

  const hint = unavailable
    ? null
    : 'Saves every chat, with its agent, project and room, to a new folder you can import on another install.';

  return (
    <SettingsSection id="settings-chat-history" title="Chat history">
      {unavailable ? <Callout variant="info">{unavailable}</Callout> : null}
      <HistoryRow
        label="Export history"
        hint={hint}
        action="Export history…"
        disabled={busy}
        onStart={() => start(() => window.electronAPI.chatHistory.export())}
        running={
          exporting
            ? {
                cancelling: state.cancelling,
                text: state.profiles.length ? 'Exporting…' : 'Starting the export…',
                counts: <ProfileCounts profiles={state.profiles} />,
              }
            : null
        }
      />
      {state.phase === 'exported' ? (
        <Callout variant="ok" layout="stacked">
          <p>
            Exported {plural(state.sessions, 'chat', 'chats')} and {plural(state.messages, 'message', 'messages')} to{' '}
            <span className="break-all">{state.folder}</span>.
          </p>
          <ProfileCounts profiles={state.profiles} />
          <p>The folder holds your whole chats, unencrypted. Keep it as you would a backup.</p>
          <Button
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => void window.electronAPI.chatHistory.reveal(state.folder)}
          >
            Show in {FILE_MANAGER}
          </Button>
        </Callout>
      ) : null}
      {state.phase === 'cancelled' ? (
        <Callout variant="default">
          {state.action === 'import'
            ? 'Import cancelled. Chats imported before you cancelled stay; importing the folder again skips them.'
            : 'Export cancelled. Its folder was deleted.'}
        </Callout>
      ) : null}
      {state.phase === 'failed' ? <Callout variant="destructive">{state.error}</Callout> : null}
      {error ? <Callout variant="destructive">{error}</Callout> : null}
      <HistoryRow
        label="Import history"
        hint={unavailable ? null : 'Adds the chats in an export folder to this install. Chats already here are left as they are.'}
        action="Import history…"
        disabled={busy}
        onStart={() => start(() => window.electronAPI.chatHistory.import())}
        running={
          importing
            ? {
                cancelling: state.cancelling,
                text: state.profiles.length ? 'Importing…' : 'Starting the import…',
                counts: <ImportCounts profiles={state.profiles} />,
              }
            : null
        }
      />
      {state.phase === 'review' ? (
        <ImportReview
          key={state.folder}
          state={state}
          onClose={() => void window.electronAPI.chatHistory.closeReview()}
          onImport={(createAgents) => start(() => window.electronAPI.chatHistory.importStart({ createAgents }))}
        />
      ) : null}
      {state.phase === 'imported' ? <ImportResult state={state} disabled={busy} onAgain={() => start(() => window.electronAPI.chatHistory.importAgain())} /> : null}
    </SettingsSection>
  );
};

/** One history action's row: its button, or Cancel and the progress while it runs. */
function HistoryRow({
  label,
  hint,
  action,
  disabled,
  onStart,
  running,
}: {
  label: string;
  hint: string | null;
  action: string;
  disabled: boolean;
  onStart: () => void;
  running: { cancelling: boolean; text: string; counts: React.ReactNode } | null;
}) {
  return (
    <SettingsRow
      label={label}
      hint={hint}
      details={
        running ? (
          <div className="flex flex-col gap-1.5" aria-live="polite">
            <p className="m-0 text-ui">{running.cancelling ? 'Cancelling…' : running.text}</p>
            {running.counts}
          </div>
        ) : null
      }
    >
      {running ? (
        <Button
          variant="secondary"
          type="button"
          disabled={running.cancelling}
          onClick={() => void window.electronAPI.chatHistory.cancel()}
        >
          Cancel
        </Button>
      ) : (
        <Button variant="secondary" type="button" disabled={disabled} onClick={onStart}>
          {action}
        </Button>
      )}
    </SettingsRow>
  );
}

function ImportResult({
  state,
  disabled,
  onAgain,
}: {
  state: Extract<ChatHistoryState, { phase: 'imported' }>;
  disabled: boolean;
  onAgain: () => void;
}) {
  const imported = sum(state.profiles, 'imported');
  const skipped = sum(state.profiles, 'skipped');
  const failed = sum(state.profiles, 'failed');
  const missing = state.profiles.some((p) => p.missing);
  const notMoved = state.profiles.some((p) => p.missing || p.refused || p.tooLarge || p.invalid || p.failed);
  return (
    <Callout variant={failed ? 'warn' : 'ok'} layout="stacked">
      <p>
        Imported {plural(imported, 'chat', 'chats')}
        {skipped ? `; ${plural(skipped, 'chat was', 'chats were')} already here` : ''}.
        {notMoved ? ' Some chats didn’t move:' : ''}
      </p>
      <ImportCounts profiles={state.profiles} />
      {state.olderStack ? (
        <p>
          This agent stack is older than the one {APP_NAME} expects. A chat whose title is already used here fails instead
          of being renamed. Update the stack, then import again.
        </p>
      ) : null}
      {state.agentsCreated.length ? <p>Created {joinNames(state.agentsCreated)} from the export.</p> : null}
      {state.agentsNotCreated.map((a) => (
        <p key={a.name}>
          {a.name} couldn’t be created, so its chats didn’t move: {a.error}
        </p>
      ))}
      <ReapplyLines state={state} />
      {failed || missing ? (
        <Button variant="secondary" size="sm" type="button" disabled={disabled} onClick={onAgain}>
          Import again
        </Button>
      ) : null}
    </Callout>
  );
}

/** What `boundary.json` brought across (ADR 0070 §8, §10). */
function ReapplyLines({ state }: { state: Extract<ChatHistoryState, { phase: 'imported' }> }) {
  const { reapplied } = state;
  if (!reapplied) {
    return <p>The folder has no {APP_NAME} records, so imported chats show under their agent without a project or room.</p>;
  }
  const parts: string[] = [];
  if (reapplied.sessions) parts.push(`projects, rooms and other details for ${plural(reapplied.sessions, 'chat', 'chats')}`);
  if (reapplied.rooms) parts.push(plural(reapplied.rooms, 'room', 'rooms'));
  if (reapplied.writingVoices) parts.push(plural(reapplied.writingVoices, 'writing voice', 'writing voices'));
  return (
    <>
      {parts.length ? <p>Also brought across {joinNames(parts)}.</p> : null}
      {reapplied.projectsNotFound.length ? (
        <p>
          {joinNames(reapplied.projectsNotFound)} {reapplied.projectsNotFound.length === 1 ? 'isn’t a project' : 'aren’t projects'} on{' '}
          {THIS_HOST}, so {reapplied.projectsNotFound.length === 1 ? 'its' : 'their'} chats are at Home.
        </p>
      ) : null}
    </>
  );
}

function reviewLine(p: ChatHistoryReviewProfile): string {
  const chats = plural(p.sessions, 'chat', 'chats');
  if (p.here) return `${profileName(p)}: ${chats}`;
  if (p.create) return `${profileName(p)}: ${chats}. This install doesn’t have this agent.`;
  return `${profileName(p)}: ${chats}, not moved, because this install has no such agent.`;
}

/**
 * The review before an import (ADR 0070 §5–6): each agent's chats in the export, and the agents
 * this install lacks, offered for creating first.
 */
function ImportReview({
  state,
  onClose,
  onImport,
}: {
  state: Extract<ChatHistoryState, { phase: 'review' }>;
  onClose: () => void;
  onImport: (createAgents: string[]) => void;
}) {
  const offered = state.profiles.filter((p) => p.create);
  const [create, setCreate] = useState<string[]>(() => offered.map((p) => p.profile));
  const toggle = (profile: string) =>
    setCreate((current) => (current.includes(profile) ? current.filter((p) => p !== profile) : [...current, profile]));
  return (
    <Sheet
      open
      onClose={onClose}
      titleId="wb-history-review-title"
      kicker="Import history"
      title="Import these chats?"
      actions={
        <>
          <Button variant="secondary" block type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" block type="button" onClick={() => onImport(create)}>
            Import
          </Button>
        </>
      }
    >
      <p className="wb-sheet-lede">Chats already here are left as they are.</p>
      <ul className="m-0 list-none p-0 text-ui">
        {state.profiles.map((p) => (
          <li key={p.profile}>{reviewLine(p)}</li>
        ))}
      </ul>
      {offered.length ? (
        <div className="flex flex-col gap-1.5">
          {offered.map((p) => (
            <ChoiceRow
              key={p.profile}
              control={<Checkbox checked={create.includes(p.profile)} onChange={() => toggle(p.profile)} />}
              title={`Create ${p.create!.displayName} first`}
              description={p.create!.role}
            />
          ))}
          <p className="m-0 text-ui">
            A created agent gets its SOUL.md from the export. Its model and tools start at this install’s defaults.
          </p>
        </div>
      ) : null}
      {state.boundaryFile === 'missing' ? (
        <p className="m-0 text-ui">This folder has no {APP_NAME} records, so chats arrive without their projects and rooms.</p>
      ) : null}
      {state.boundaryFile === 'unreadable' ? (
        <p className="m-0 text-ui">
          {APP_NAME} couldn’t read boundary.json in this folder, so chats arrive without their projects and rooms, and missing
          agents can’t be created.
        </p>
      ) : null}
    </Sheet>
  );
}
