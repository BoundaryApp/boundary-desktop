import React from 'react';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { APP_NAME } from '../../../shared/buildIdentity';
import { THIS_HOST } from '../thisHost';

const PROJECT_STARTERS = [
  'Summarize what’s in this folder',
  'What changed here most recently?',
  'Draft a README for this project',
];

const GENERAL_STARTERS = [
  'Plan my week from a list of tasks',
  'Draft a short email asking to meet next week',
  `Explain how projects and sources work in ${APP_NAME}`,
];

/** Starter prompts; they fill the composer for editing and never send on their own. */
export const ThreadStarters: React.FC<{
  project: HermesProjectRecord | null;
  onStarter: (text: string) => void;
}> = ({ project, onStarter }) => (
  <div className="wb-starters" role="list" aria-label="Starter prompts">
    {(project ? PROJECT_STARTERS : GENERAL_STARTERS).map((starter) => (
      <button
        key={starter}
        type="button"
        role="listitem"
        className="wb-starter"
        onClick={() => onStarter(starter)}
      >
        {starter}
      </button>
    ))}
  </div>
);

const greeting = (project: HermesProjectRecord | null): string =>
  project ? `Ask about ${project.name}` : 'What can I help with?';

/**
 * What an empty transcript shows: starters for a chat, a quiet note for a room. `centred` is the
 * empty chat with its composer in the middle (ADR 0084 §1): only the greeting goes above it, and
 * the thread draws the starters under the composer.
 */
export const ThreadEmpty: React.FC<{
  connecting: boolean;
  /** The room's slug in a channel, else null. */
  channelSlug: string | null;
  project: HermesProjectRecord | null;
  onStarter: (text: string) => void;
  centred?: boolean;
}> = ({ connecting, channelSlug, project, onStarter, centred = false }) => (
  <div className="wb-log-empty">
    {connecting ? (
      <p className="wb-log-empty-sub">Connecting folder…</p>
    ) : channelSlug != null ? (
      <>
        <h2>#{channelSlug} is quiet</h2>
        <p className="wb-log-empty-sub">
          Post for the room; @ a member to ask for a reply.
        </p>
      </>
    ) : centred ? (
      <h2>{greeting(project)}</h2>
    ) : (
      <>
        <h2>{greeting(project)}</h2>
        <p className="wb-log-empty-sub">
          {project
            ? 'Files stay on disk. Your assistant reads them where they are.'
            : `Replies come from your assistant on ${THIS_HOST}.`}
        </p>
        <ThreadStarters project={project} onStarter={onStarter} />
        <p className="wb-log-empty-keys">
          <kbd>Enter</kbd> to send · <kbd>Shift</kbd> <kbd>Enter</kbd> for a new line ·{' '}
          <kbd>@</kbd> to mention
        </p>
      </>
    )}
  </div>
);
