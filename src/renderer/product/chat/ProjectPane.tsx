import React, { useState } from 'react';
import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { abbreviateHome } from '../../../shared/utils/format';
import { builtinAgentName } from '../../../shared/hermesAgentIdentity';
import { formatRowTime } from '../../../shared/messageTime';
import { newestFirst } from '../../../shared/utils/sort';
import { ProjectGlyph } from './ProjectGlyph';
import { ConversationMark } from './ConversationMark';
import { conversationTitle } from './conversationKinds';
import { inProject } from './projectMove';
import { findRunningTurn, useRunningTurns } from './runningTurns';
import { RunningTurnDot } from './WorkingDot';
import { Button } from '../../components/ui/button';
import { Textarea } from '../../components/ui/textarea';
import { InspectorToggle } from './InspectorToggle';

interface ProjectPaneProps {
  /** The project the rail shows; null is No project. */
  project: HermesProjectRecord | null;
  threads: HermesChatThreadSummary[];
  channels: ChannelRecord[];
  agents: AgentProfile[];
  sameChat: (a: string | null | undefined, b: string | null | undefined) => boolean;
  onOpenThread: (id: string) => void;
  onOpenChannel: (channel: ChannelRecord) => void;
  /** Start a chat here; with text, it is sent as the first message. */
  onStartChat: (text?: string) => void;
  onNewChannel: () => void;
  onRevealInFinder?: () => void;
}

/**
 * A project's home (ADR 0024 §4): start a chat that lives here, and everything already
 * filed here. Picking a project in the rail opens this; it never changes an open chat.
 */
export const ProjectPane: React.FC<ProjectPaneProps> = ({
  project,
  threads,
  channels,
  agents,
  sameChat,
  onOpenThread,
  onOpenChannel,
  onStartChat,
  onNewChannel,
  onRevealInFinder,
}) => {
  const [draft, setDraft] = useState('');
  const runningTurns = useRunningTurns();
  const hermesName = builtinAgentName(agents);
  const projectId = project?.id ?? null;
  const chats = threads
    .filter((t) => (t.kind === 'hermes' || t.kind === 'side') && inProject(t, projectId))
    .sort(newestFirst);
  const rooms = channels
    .filter((c) => (c.projectId ?? null) === projectId)
    .sort(newestFirst);
  const name = project?.name ?? 'No project';

  const start = () => {
    const text = draft.trim();
    onStartChat(text || undefined);
    setDraft('');
  };

  return (
    <div className="wb-recent-pane">
      <div className="wb-thread-head">
        <div className="wb-thread-id">
          <ProjectGlyph project={project} />
          <span className="wb-thread-id-copy">
            <strong>{name}</strong>
            {project ? (
              <span className="wb-thread-kind">
                Project · <span className="mono">{abbreviateHome(project.hostPath)}</span>
              </span>
            ) : null}
          </span>
        </div>
        <span className="wb-grow" aria-hidden="true" />
        {project && onRevealInFinder ? (
          <span className="wb-thread-head-actions">
            <Button variant="secondary" size="sm" type="button" onClick={onRevealInFinder}>
              Open in Finder
            </Button>
          </span>
        ) : null}
        <InspectorToggle />
      </div>

      <div className="wb-recent-list wb-project-page">
        <div className="wb-project-start">
          <Textarea
            variant="bare"
            className="wb-project-start-input"
            rows={2}
            value={draft}
            aria-label={project ? `Start a chat in ${name}` : 'Start a chat with no project'}
            placeholder={
              project
                ? `Start a chat in ${name}`
                : `Ask ${hermesName} anything · no project folder`
            }
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                start();
              }
            }}
          />
          <div className="wb-project-start-row">
            <span className="wb-quiet">
              {project
                ? `New chats here work in ${abbreviateHome(project.hostPath)}.`
                : `${hermesName} works without a project folder in these chats.`}
            </span>
            <Button variant="primary" block type="button" onClick={start}>
              {draft.trim() ? 'Start chat' : 'New chat'}
            </Button>
          </div>
        </div>

        <section className="wb-project-sect" aria-label="Chats">
          <div className="wb-time">
            Chats <span className="mono">{chats.length}</span>
          </div>
          {chats.length === 0 ? (
            <p className="wb-quiet">No chats yet. Start one above.</p>
          ) : (
            chats.map((thread) => (
              <button
                key={thread.id}
                type="button"
                className="wb-jump wb-all-row"
                onClick={() => onOpenThread(thread.id)}
              >
                <ConversationMark kind={thread.kind ?? 'hermes'} size={24} />
                <span className="wb-all-copy">
                  <span className="wb-jump-title">{conversationTitle(thread, agents)}</span>
                </span>
                <RunningTurnDot
                  turn={findRunningTurn(runningTurns, thread.id, sameChat)}
                  label={`${hermesName} is working`}
                />
                <span className="wb-all-when">{formatRowTime(Date.parse(thread.updatedAt ?? ''))}</span>
              </button>
            ))
          )}
        </section>

        <section className="wb-project-sect" aria-label="Channels">
          <div className="wb-time wb-project-sect-head">
            <span>
              Channels <span className="mono">{rooms.length}</span>
            </span>
            <button type="button" className="wb-link" onClick={onNewChannel}>
              New channel
            </button>
          </div>
          {rooms.length === 0 ? (
            <p className="wb-quiet">No channels in {project ? name : 'this list'}.</p>
          ) : (
            rooms.map((room) => (
              <button
                key={room.id}
                type="button"
                className="wb-jump wb-all-row"
                onClick={() => onOpenChannel(room)}
              >
                <ConversationMark kind="channel" size={24} />
                <span className="wb-all-copy">
                  <span className="wb-jump-title mono">#{room.slug}</span>
                </span>
                <span className="wb-all-when">{formatRowTime(Date.parse(room.updatedAt ?? ''))}</span>
              </button>
            ))
          )}
        </section>
      </div>
    </div>
  );
};
