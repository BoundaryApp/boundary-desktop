import React, { useEffect } from 'react';
import { InspectorToggle } from '../InspectorToggle';
import { ScopeChip } from '../ScopeSwitcher';
import { AgentScopeNote } from '../AgentScopeNote';

/**
 * Stand-ins for the chat runtime and thread under WorkbenchChatScreen's tests: the thread shows
 * its title, kind, handed-down draft, quote and focus as text, and a button for each callback
 * the screen passes it, and the real inspector toggle and scope chip its header draws. Load each with `vi.mock('../WorkbenchThread', () => import('./workbenchChatScreenMocks'))`.
 */
export const HermesChatRuntimeProvider = ({ children }: { children: React.ReactNode }) => (
  <>{children}</>
);

/** What the stand-in thread reports as each chat's changed files; `[]` unless a test sets it. */
let mockChatFiles: Record<string, string[]> = {};
/** Without `sessionId`, every chat reports `relPaths`. */
export function setMockChatFiles(relPaths: string[], sessionId = '*'): void {
  mockChatFiles = sessionId === '*' ? { '*': relPaths } : { ...mockChatFiles, [sessionId]: relPaths };
}

/** Reports the chat's files as the real thread does, once per chat and project. */
function ReportChatFiles({
  sessionId,
  projectId,
  onChatFilesChange,
}: {
  sessionId: string | null;
  projectId: string | null;
  onChatFilesChange?: (files: { sessionId: string | null; projectId: string; relPaths: string[] } | null) => void;
}): null {
  useEffect(() => {
    const relPaths = mockChatFiles[sessionId ?? ''] ?? mockChatFiles['*'] ?? [];
    onChatFilesChange?.(projectId ? { sessionId, projectId, relPaths } : null);
    return () => onChatFilesChange?.(null);
  }, [sessionId, projectId, onChatFilesChange]);
  return null;
}

export const WorkbenchThread = ({
  sessionId = null,
  activeProject = null,
  onChatFilesChange,
  threadTitle,
  kind,
  agent = null,
  agentScope = null,
  initialDraft,
  initialQuote,
  draftKey,
  focusText,
  dmTabs,
  onCreateAgentFromDraft,
  onRenameChannel,
  onDeleteChannel,
  onDeleteChat,
  onOpenAgentDm,
  toolsEnabled,
  onToolsEnabledChange,
  onCheckReply,
  onAddCodingFolder,
  onOpenProjectFile,
  composerInsert,
}: {
  sessionId?: string | null;
  activeProject?: { id: string } | null;
  onChatFilesChange?: (files: { sessionId: string | null; projectId: string; relPaths: string[] } | null) => void;
  onOpenProjectFile?: (relativePath: string) => void;
  composerInsert?: { relPath: string; seq: number } | null;
  onCheckReply?: (check: { messageId: string; markdown: string; source: string }) => void;
  onAddCodingFolder?: () => void;
  toolsEnabled?: boolean;
  onToolsEnabledChange?: (enabled: boolean) => void;
  threadTitle: string;
  kind?: string | null;
  agent?: { displayName: string } | null;
  agentScope?: { projectName: string | null } | null;
  initialDraft?: string | null;
  initialQuote?: string | null;
  draftKey?: number | null;
  focusText?: string | null;
  dmTabs?: { count: number; onChange: (tab: 'messages' | 'channels') => void } | null;
  onCreateAgentFromDraft?: (payload: { displayName: string; handle: string; role: string }) => void;
  onRenameChannel?: () => void;
  onDeleteChannel?: () => void;
  onDeleteChat?: () => void;
  onOpenAgentDm?: () => void;
}) => (
  <div>
    <ReportChatFiles sessionId={sessionId} projectId={activeProject?.id ?? null} onChatFilesChange={onChatFilesChange} />
    <InspectorToggle />
    <span data-testid="thread-title">
      thread:{threadTitle}
      {kind === 'side' ? ' side' : ''}
      {kind === 'channel' ? ' channel' : ''}
    </span>
    <ScopeChip />
    {sessionId ? <p data-testid="thread-session">session:{sessionId}</p> : null}
    {kind === 'dm' && agent && agentScope ? <AgentScopeNote agentName={agent.displayName} scope={agentScope} /> : null}
    {initialDraft ? <p>draft:{initialDraft}</p> : null}
    {draftKey != null ? <p data-testid="draft-key">{draftKey}</p> : null}
    {initialQuote ? <p>quote:{initialQuote}</p> : null}
    {focusText ? <p>focus:{focusText}</p> : null}
    {onOpenProjectFile ? (
      <button type="button" onClick={() => onOpenProjectFile('letters/acme.md')}>
        Files line: letters/acme.md
      </button>
    ) : null}
    {composerInsert ? (
      <p>
        insert:{composerInsert.relPath}#{composerInsert.seq}
      </p>
    ) : null}
    <button
      type="button"
      role="switch"
      aria-label="Tools"
      aria-checked={Boolean(toolsEnabled)}
      onClick={() => onToolsEnabledChange?.(!toolsEnabled)}
    />
    {onRenameChannel ? (
      <button type="button" onClick={onRenameChannel}>
        Rename channel…
      </button>
    ) : null}
    {onDeleteChannel ? (
      <button type="button" onClick={onDeleteChannel}>
        Delete channel…
      </button>
    ) : null}
    {onDeleteChat ? (
      <button type="button" onClick={onDeleteChat}>
        Delete chat…
      </button>
    ) : null}
    {kind === 'side' && agent && onOpenAgentDm ? (
      <button type="button" onClick={onOpenAgentDm}>
        Open DM with {agent.displayName}
      </button>
    ) : null}
    {onCreateAgentFromDraft ? (
      <button
        type="button"
        onClick={() =>
          onCreateAgentFromDraft({ displayName: 'Hermes', handle: 'hermes', role: 'Helps.' })
        }
      >
        Create drafted agent
      </button>
    ) : null}
    {onAddCodingFolder ? (
      <button type="button" onClick={onAddCodingFolder}>
        Get started: coding folder
      </button>
    ) : null}
    {onCheckReply ? (
      <button
        type="button"
        onClick={() => onCheckReply({ messageId: 'm1', markdown: 'A reply to check.', source: 'Reply' })}
      >
        Check writing
      </button>
    ) : null}
    {dmTabs ? (
      <button type="button" onClick={() => dmTabs.onChange('channels')}>
        In channels {dmTabs.count}
      </button>
    ) : null}
  </div>
);
