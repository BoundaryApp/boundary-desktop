import React, { Profiler, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AgentScopeNote } from './AgentScopeNote';
import { identitySameChat, type SameChat } from './chatIdentity';
import { abbreviateHome, pathBasename } from '../../../shared/utils/format';
import { ComposerPrimitive, ThreadPrimitive } from '@assistant-ui/react';
import { useAui, useAuiState } from '@assistant-ui/store';
import type { HermesConversationKind } from '../../../shared/types/hermesChat';
import type { AgentDraftProposal, AgentProfile, DeletedAgent } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import type {
  HermesProjectRecord,
  SessionProjectMark,
} from '../../../shared/types/hermesProjectTypes';
import { isCronSessionSource } from '../../../shared/types/hermesSessionSource';
import { useSetupOffer } from './setupOffers';
import { ProjectPicker } from './ProjectPicker';
import { useOwnerDocument, useOwnerWindow } from '@boundaryapp/ui/ownerDocument';
import { InferenceChip } from './InferenceChip';
import { HostAccessChip } from './HostAccessChip';
import { projectInferenceKey } from './projectInferenceKey';
import {
  BranchContext,
  BranchMarkAtEnd,
  BranchMarkContext,
  type BranchMarkInfo,
  type BranchRequest,
  EarlierVersionNotice,
  ProjectFilesContext,
  type ProjectFiles,
  ReplyExtrasContext,
  type ReplyExtras,
  SelectionQuote,
  RewindAllowedContext,
} from './MessageActions';
import { HtmlPreviewSheet } from './HtmlPreviewSheet';
import { projectContainerPaths, projectRelativePath } from '../../../shared/hermesToolPaths';
import { FinishedTasksNote, TaskCardsContext } from './TaskCards';
import { PlanCardsContext } from './PlanCard';
import { BackgroundTurnNote, TurnNoteContext } from './TurnNotes';
import { parseMemberMentions } from '../../../shared/hermesMentions';
import { BUILTIN_AGENT_FALLBACK, builtinAgentName } from '../../../shared/hermesAgentIdentity';
import { type DmTab } from './MentionsPane';
import { DmContextChip, DmFindBar, DmHorizonContext, DmLogHead } from './DmThreadTools';
import { horizonLabel, horizonPlacement, rowIdsKey } from './dmHorizon';
import { withQuote } from '../../../shared/markdownText';
import { formatPhaseLine, sharedFallbackMarkText } from './chatTelemetryFormat';
import { ContextMeter } from './ContextMeter';
import { ThreadEmpty, ThreadStarters } from './ThreadEmpty';
import { GetStartedList } from './GetStartedList';
import { RunButton } from './RunButton';
import { BUSY_SEND_CHOICES, BusySendMenu } from './BusySendMenu';
import { useListNavigation } from '@boundaryapp/ui/use-list-navigation';
import { QueueChips } from './QueueChips';
import { useRunQueueControl } from './useRunQueueControl';
import { projectMarkText } from './projectMove';
import { ProjectGlyph } from './ProjectGlyph';
import { onReactRender } from '../../debug/lagProbe';
import { formatInferenceChipTitle, inferenceMarkLabel } from '../../../shared/inferenceDisplay';
import {
  AssistantMessageContext,
  type AssistantMessageContextValue,
  MESSAGE_COMPONENTS,
  type SoulDraftApply,
  type SoulDraftApplyResult,
} from './ThreadMessages';
import { LiveTurnView } from './LiveTurnView';
import { LiveHeldLine, type ChatLink } from './HeldTurnLine';
import { useRunQueueKey, useServerPath } from './HermesChatRuntimeProvider';
import { useReturnedSends } from './heldActions';
import { useDropCancelledMessage } from './useDropCancelledMessage';
import {
  mergePlacedMarks,
  messageTimesKey,
  parseTurnTimes,
  placeTranscriptMarks,
  TranscriptMarksAtEnd,
  TranscriptMarksContext,
  turnTimesKey,
  type TranscriptMark,
} from './TranscriptMarks';
import { TurnChangesLine } from './TurnChangesLine';
import { turnLineTime, useHostChanges } from './useHostChanges';
import { ThreadHead } from './ThreadHead';
import {
  poolLevelMarks,
  poolMoveMarks,
  poolReplyTurns,
  PoolReplyLinesContext,
  type PoolReplyLineView,
  replyTimesKey,
} from './PoolReplyLine';
import { CONFIDENTIAL_COPY } from '../inference/confidentialCopy';
import { poolModelName } from '../inference/entries';
import { poolContext, useConfidentialState } from '../inference/useConfidentialState';
import { ThreadInterrupts } from './ThreadInterrupts';
import { MentionMenu } from './MentionMenu';
import { useLiveTurn } from './useLiveTurn';
import { useOnChatSwitch } from './useOnChatSwitch';
import { findRunningTurn, isOwnedRunningTurn, useRunningTurns } from './runningTurns';
import { useChatInterrupts } from './useChatInterrupts';
import { useMentionMenu } from './useMentionMenu';
import { ComposerFileChips } from './ComposerFileChips';
import { ComposerZoneLine } from './ComposerZoneLine';
import { CrossingRow } from './CrossingLine';
import { useFallbackCrossing } from './useWordsZones';
import { withFileReference } from './fileReferences';
import { useCommandMenu } from './useCommandMenu';
import { CommandMenu } from './CommandMenu';
import { KeptVoiceChip, MessageVoiceChip } from './WritingVoiceChips';
import { useStackCapability } from '../stackCapabilities';
import { useChatWritingVoice } from './useChatWritingVoice';
import { useWritingVoiceOptions } from '../writingVoices/useWritingVoiceOptions';
import { useChatInference } from './useChatInference';
import { NO_LOCAL_MODEL_TEXT, PoolStopPrompt } from './PoolStopPrompt';
import { composerBlockFor, composerGate } from './composerGate';
import { composerSharedHint, sharedFoldersIn, useSharedFoldersOnMac } from './sharedFolderProject';
import { Button } from '@boundaryapp/ui/button';
import { Switch } from '@boundaryapp/ui/switch';
import { Tabs, TabsContent } from '@boundaryapp/ui/tabs';
import type { PatchProjectInference } from './useProjects';
import { chatFilesKeyOf, type ChatFiles } from './chatFiles';
import { BRANCHED, WAITING_FOR_MODEL } from './chatLabels';
import { agentInProject, type ProjectAgentMembership } from '../../../shared/projectAgents';
import { formatModKey } from '../../../shared/appCommands';
import { isMacPlatform } from '../useAppShortcuts';

export interface BranchedFrom {
  parentTitle: string;
  branchedAt: string;
  seededCount: number;
  onOpenParent: () => void;
  /** Show the "Branched into a new chat · Go back" toast (right after branching). */
  justBranched?: boolean;
  onDismissToast?: () => void;
}

const BRANCH_TOAST_MS = 6000;
const NOTICE_MS = 4000;
/** Stop ignores clicks this soon after a run starts, so a double-click on Send can't stop it. */
export const STOP_GUARD_MS = 350;

interface WorkbenchThreadProps {
  sessionId: string | null;
  /** Whether two ids name the same chat (a runtime id and its stored id). */
  sameChat?: SameChat;
  threadTitle: string;
  agent?: AgentProfile | null;
  /** Hermes chat, DM, side chat or channel (ADR 0023). Omitted reads as a DM. */
  kind?: HermesConversationKind | null;
  channel?: ChannelRecord | null;
  agents?: AgentProfile[];
  /** Agents the owner deleted, for the names on their old replies. */
  deletedAgents?: DeletedAgent[];
  /** Which agents are in which projects: in a project's channel only they can be @-mentioned. */
  projectAgents?: ProjectAgentMembership | null;
  /** The conversation's own project (a DM: the folder it works in), not the rail's. */
  activeProject: HermesProjectRecord | null;
  projects: HermesProjectRecord[];
  activeProjectId: string | null;
  /**
   * ADR 0024: open Move to project… (a DM: its folder sheet). With it, a started chat's
   * project chip is fixed and the header shows project / title; without it the chip is a
   * picker, as for a chat with no messages yet.
   */
  onMoveProject?: () => void;
  /**
   * An agent thread's scope (quiet start decision 9): null for its Home thread, else the
   * project's name. Absent for other kinds. A project thread's folder chip is fixed.
   */
  agentScope?: { projectName: string | null } | null;
  /** Why Move is unavailable right now (a reply is running), or null. */
  moveDisabledReason?: string | null;
  /** Moves and DM folder changes, drawn in the transcript like inference switches. */
  projectMarks?: SessionProjectMark[];
  connecting?: boolean;
  rpcAvailable?: boolean;
  toolsEnabled: boolean;
  onToolsEnabledChange: (enabled: boolean) => void;
  /** Make channel; offered on Hermes chats only. */
  onMakeChannel?: () => void;
  /** Channels: rename the room from the title menu (ADR 0010 §3). */
  onRenameChannel?: () => void;
  /** Channels: delete the room from the title menu (ADR 0010 §3). */
  onDeleteChannel?: () => void;
  onDeleteChat?: () => void;
  /** When the conversation started, for the header's "started …" / "since …". */
  startedAt?: string | null;
  /** The gateway session's source; a `cron` session is read-only (CR 0033). */
  source?: string | null;
  /** Hermes chats: New chat (⌘N) in the header. */
  onNewChat?: () => void;
  /** Side chats: open the agent's one ongoing DM. */
  onOpenAgentDm?: () => void;
  /** Open a kanban task's page, from a task card or a "finished" line. */
  onOpenTask?: (taskId: string) => void;
  /** Start a branch from a message; omitted in channels, where Branch is hidden. */
  onBranch?: (request: BranchRequest) => void;
  /** Set when this chat is a branch: where it came from and where its copies end. */
  branchedFrom?: BranchedFrom | null;
  /** Prompt handed back by a branch; goes in the composer once, unsent. */
  initialDraft?: string | null;
  /** Send `initialDraft` as soon as it lands (a chat started from the project page). */
  initialSend?: boolean;
  /** A quote waiting above the composer once (Mentions: Continue in DM, ADR 0023 §6). */
  initialQuote?: string | null;
  /**
   * Changes with each hand-off, so one that arrives while this chat is already open still
   * lands, including the same text twice.
   */
  draftKey?: number | null;
  onDraftConsumed?: () => void;
  /** Mentions: Open in #room scrolls to your message with this text, once. */
  focusText?: string | null;
  /** DMs: Messages | In channels in the header (ADR 0023 §6). */
  dmTabs?: { active: DmTab; count: number; onChange: (tab: DmTab) => void } | null;
  onAddAgentToChannel?: (agent: AgentProfile) => void;
  /** Channels: adds an agent to this room; resolves true once they're a member. */
  onAddChannelMember?: (agentSlug: string) => Promise<boolean>;
  onSelectProject: (projectId: string) => void;
  onClearProject: () => void;
  onNewProject: () => void;
  /** Opens the sheet that adds a coding folder; with it, an empty Hermes chat shows Get started. */
  onAddCodingFolder?: () => void;
  onCreateAgentFromDraft?: (payload: AgentDraftProposal) => void;
  onEditAgentDraft?: (payload: AgentDraftProposal) => void;
  /** Writes a soul-draft card's soul (ADR 0075 §6); with onReviewSoulDraft, gates the card. */
  onApplySoulDraft?: (payload: SoulDraftApply) => Promise<SoulDraftApplyResult>;
  onReviewSoulDraft?: (slug: string, soul: string) => void;
  /** Share a message to a Circle; absent when the user is in no Circle (ADR 0042 §9). */
  onShareToCircle?: (share: { text: string; role: 'user' | 'assistant'; model?: string }) => void;
  /** Sends a reply to the writing check in the right panel; absent where there is no right panel. */
  onCheckReply?: (check: { messageId: string; markdown: string; source: string }) => void;
  /** Sends a project file the agent wrote to the writing check in the right panel. */
  onCheckProjectFile?: (projectId: string, relativePath: string) => void;
  /** A Files line name opens the file's preview in the Project tab (ADR 0078 §7). */
  onOpenProjectFile?: (relativePath: string) => void;
  /** A main-folder file to add to the composer (Add to chat, ADR 0078 §6); each `seq` once. */
  composerInsert?: { relPath: string; seq: number } | null;
  /**
   * The files this chat's write tools touched, for the Project tab's Recent view (ADR 0078 §3),
   * which sits outside the chat runtime. Null when the thread goes or has no project.
   */
  onChatFilesChange?: (files: ChatFiles | null) => void;
  /** Saves the chat's project pin (Allow level B) and updates the project list. */
  patchInference?: PatchProjectInference;
  /**
   * The agent panel's layout (ADR 0058 §7): no header, since the panel draws its own; no
   * project chip; `placeholder` for the idle composer; Escape left to close the panel rather
   * than stop a reply; and prompts too wide for 384 pixels opened in the app window, by a link
   * reading `openLabel` when set.
   */
  compact?: { placeholder: string; onOpenInWindow: () => void; openLabel?: string } | null;
  /** A chat's name and how to open it, for the held line's links (workload plan Phase 1a). */
  resolveChat?: (sessionId: string) => ChatLink;
}

// Stable default: a fresh `[]` per render would retrigger the mention effect forever.
const NO_AGENTS: AgentProfile[] = [];
const NO_PROJECT_MARKS: SessionProjectMark[] = [];

/**
 * In a DM with tabs, the thread below its header is the Messages panel of the header's tabs.
 * Elsewhere the header and thread render as they are. A DM is its own session, so the wrapper
 * only changes when the thread remounts anyway.
 */
const DmTabsFrame: React.FC<{
  tabs: { active: DmTab; onChange: (tab: DmTab) => void } | null | undefined;
  head: React.ReactNode;
  children: React.ReactNode;
}> = ({ tabs, head, children }) =>
  tabs ? (
    <Tabs value={tabs.active} onValueChange={(value) => tabs.onChange(value as DmTab)} className="contents">
      {head}
      <TabsContent value="messages" className="wb-dm-panel">
        {children}
      </TabsContent>
    </Tabs>
  ) : (
    <>
      {head}
      {children}
    </>
  );

export const WorkbenchThread: React.FC<WorkbenchThreadProps> = ({
  sessionId,
  sameChat = identitySameChat,
  resolveChat,
  threadTitle,
  agent = null,
  kind = null,
  channel = null,
  agents = NO_AGENTS,
  deletedAgents,
  projectAgents = null,
  activeProject,
  projects,
  activeProjectId,
  onMoveProject,
  agentScope = null,
  moveDisabledReason = null,
  projectMarks = NO_PROJECT_MARKS,
  connecting = false,
  rpcAvailable = true,
  toolsEnabled,
  onToolsEnabledChange,
  onMakeChannel,
  onRenameChannel,
  onDeleteChannel,
  onDeleteChat,
  startedAt = null,
  source = null,
  onNewChat,
  onOpenAgentDm,
  onOpenTask,
  onBranch,
  branchedFrom = null,
  compact = null,
  initialDraft = null,
  initialSend = false,
  initialQuote = null,
  draftKey = null,
  onDraftConsumed,
  focusText = null,
  dmTabs = null,
  onAddAgentToChannel,
  onAddChannelMember,
  onSelectProject,
  onClearProject,
  onNewProject,
  onAddCodingFolder,
  onCreateAgentFromDraft,
  onEditAgentDraft,
  onApplySoulDraft,
  onReviewSoulDraft,
  onShareToCircle,
  onCheckReply,
  onCheckProjectFile,
  onOpenProjectFile,
  composerInsert = null,
  onChatFilesChange,
  patchInference,
}) => {
  // Read when Share is pressed, so the reply carries the model the chip shows then.
  const shareModelRef = useRef<string | null>(null);
  const showBranchToast = Boolean(branchedFrom?.justBranched);
  const dismissBranchToast = branchedFrom?.onDismissToast;
  useEffect(() => {
    if (!showBranchToast || !dismissBranchToast) return;
    const timer = setTimeout(dismissBranchToast, BRANCH_TOAST_MS);
    return () => clearTimeout(timer);
  }, [showBranchToast, dismissBranchToast]);

  const branchMark = useMemo<BranchMarkInfo | null>(
    () =>
      branchedFrom
        ? {
            seededCount: branchedFrom.seededCount,
            parentTitle: branchedFrom.parentTitle,
            branchedAt: branchedFrom.branchedAt,
            onOpenParent: branchedFrom.onOpenParent,
          }
        : null,
    [
      branchedFrom?.seededCount,
      branchedFrom?.parentTitle,
      branchedFrom?.branchedAt,
      branchedFrom?.onOpenParent,
    ]
  );
  const setupOffer = useSetupOffer(sessionId, sameChat);
  const [dismissedDrafts, setDismissedDrafts] = useState<Set<string>>(new Set());
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // Reply extras (message-actions Phase 4): a quote waiting above the composer, and a
  // short notice for Save / Reveal outcomes.
  const [quote, setQuote] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  // Phase 7a: Search this DM. ⌘F opens it in DMs only; Esc hands focus back to the composer.
  // One kind decides every kind test (ADR 0023); an omitted kind reads as a DM.
  const conversationKind: HermesConversationKind = kind ?? 'dm';
  const isChannel = conversationKind === 'channel';
  const isDm = conversationKind === 'dm';
  // Filed conversations have Move in the title menu (ADR 0024 §5–6); the empty composer has
  // nothing to move yet.
  const filed = !isDm && Boolean(onMoveProject);
  const [findOpen, setFindOpen] = useState(false);
  const ownerDocument = useOwnerDocument();
  const ownerWindow = useOwnerWindow();
  useOnChatSwitch(sessionId, sameChat, () => setFindOpen(false));
  useEffect(() => {
    if (!isDm) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'f') return;
      if (event.shiftKey || event.altKey) return;
      event.preventDefault();
      setFindOpen(false);
      // Re-mounting focuses the field even when the bar was already open.
      requestAnimationFrame(() => setFindOpen(true));
    };
    ownerWindow.addEventListener('keydown', onKey);
    return () => ownerWindow.removeEventListener('keydown', onKey);
  }, [isDm, ownerWindow]);
  // The transcript is read through selectors that return strings and numbers, never the
  // message array: the runtime rebuilds that array on every streamed chunk (BD-0540).
  const messageCount = useAuiState((s) => s.thread.messages.length);
  const hasMessages = messageCount > 0;
  // Old transcripts name a moved project's old /opt/projects path (ADR 0080 §9).
  const currentContainerPath = activeProject?.containerPath;
  const legacyContainerPath = activeProject?.legacyContainerPath;
  const containerPath = useMemo(
    () =>
      currentContainerPath
        ? projectContainerPaths({ containerPath: currentContainerPath, legacyContainerPath })
        : null,
    [currentContainerPath, legacyContainerPath]
  );
  const chatFilesKey = useAuiState((s) => chatFilesKeyOf(s.thread.messages, containerPath));
  const chatFilesRef = useRef(onChatFilesChange);
  chatFilesRef.current = onChatFilesChange;
  const chatProjectId = activeProject?.id ?? null;
  useEffect(() => {
    chatFilesRef.current?.(
      chatProjectId
        ? { sessionId, projectId: chatProjectId, relPaths: chatFilesKey ? chatFilesKey.split('\n') : [] }
        : null
    );
  }, [sessionId, chatProjectId, chatFilesKey]);
  useEffect(() => () => chatFilesRef.current?.(null), []);
  const live = useLiveTurn({ sessionId, sameChat, containerPath, isDm, hasMessages });
  const { phase, phaseEvent, usage, livePhase } = live;
  const closeFind = useCallback(() => {
    setFindOpen(false);
    inputRef.current?.focus();
  }, []);
  const onQuote = useCallback((text: string) => {
    setQuote(text);
    inputRef.current?.focus();
  }, []);
  const aui = useAui();
  // Writing voices (ADR 0056 §6): a chip on the message, or a voice kept for the chat.
  const voices = useWritingVoiceOptions();
  const chatVoice = useChatWritingVoice(sessionId, voices);
  const [voiceChip, setVoiceChip] = useState<string | null>(null);
  const voiceChipRef = useRef<string | null>(null);
  voiceChipRef.current = voiceChip;
  useOnChatSwitch(sessionId, sameChat, () => setVoiceChip(null));
  /** Before each send: the chip's voice rides in the run config once, then the chip goes. */
  const armSendVoice = useCallback(() => {
    const id = voiceChipRef.current;
    aui.composer.setRunConfig(id ? { custom: { writingVoiceId: id } } : {});
    if (id) {
      setVoiceChip(null);
      // The send reads it synchronously; after that, a Retry must not find it (it reads the
      // composer's run config).
      queueMicrotask(() => aui.composer.setRunConfig({}));
    }
  }, [aui]);

  /** Puts a waiting quote into the outgoing text; call right before a send. */
  const applyQuote = useCallback(() => {
    if (!quote) return;
    aui.composer.setText(withQuote(quote, aui.composer.getState().text));
    setQuote(null);
  }, [aui, quote]);

  /**
   * Sends now. Given `text`, that text replaces the composer's and goes out as it is (a
   * waiting quote stays for the user's own message); otherwise the composer's text goes out
   * with the quote.
   */
  const sendNow = useCallback(
    (text?: string) => {
      if (text != null) aui.composer.setText(text);
      else applyQuote();
      armSendVoice();
      aui.composer.send();
    },
    [aui, applyQuote, armSendVoice]
  );

  const [previewPath, setPreviewPath] = useState<string | null>(null);
  useOnChatSwitch(sessionId, sameChat, () => setPreviewPath(null));
  const projectFiles = useMemo<ProjectFiles>(
    () => ({
      project: activeProject,
      onNotice: setNotice,
      onCheckFile: onCheckProjectFile,
      onPreview: setPreviewPath,
      onOpenFile: onOpenProjectFile,
    }),
    [activeProject, onCheckProjectFile, onOpenProjectFile]
  );
  // Reveal only for a page inside the bound project's folder, on a host that can see it.
  const hostFolders = useStackCapability('hostFolders');
  const previewRelative = previewPath
    ? projectRelativePath(previewPath, containerPath)
    : null;
  const revealPreview =
    hostFolders && activeProject && previewRelative
      ? () => {
          void window.electronAPI.hermesChat
            .revealProjectFile({ projectId: activeProject.id, relativePath: previewRelative })
            .then((result) => {
              if (!result.success) setNotice(result.error ?? 'Could not show the file.');
            });
        }
      : undefined;

  const replyExtras = useMemo<ReplyExtras>(
    () => ({
      onQuote,
      saveTo: activeProject
        ? {
            projectName: activeProject.name,
            onSave: (markdown: string) => {
              void window.electronAPI.hermesChat
                .saveReply({ projectId: activeProject.id, content: markdown })
                .then((result) => {
                  if (result.success && result.path) {
                    setNotice(`Saved ${pathBasename(result.path)}`);
                  } else if (!result.canceled) {
                    setNotice(result.error ?? 'Could not save the reply.');
                  }
                });
            },
          }
        : undefined,
      onShare: onShareToCircle
        ? ({ text, role }) =>
            onShareToCircle({
              text,
              role,
              ...(role === 'assistant' && shareModelRef.current ? { model: shareModelRef.current } : {}),
            })
        : undefined,
      onCheck: onCheckReply,
    }),
    [onQuote, activeProject, onShareToCircle, onCheckReply]
  );

  // A branch from a prompt hands the prompt back, unsent. Once per hand-off: at mount, or
  // when `draftKey` changes while this chat is open. The runtime for this chat is ready by the
  // time the thread mounts.
  const draftRef = useRef({ initialDraft, initialSend, initialQuote, onDraftConsumed });
  draftRef.current = { initialDraft, initialSend, initialQuote, onDraftConsumed };
  useEffect(() => {
    const {
      initialDraft: draft,
      initialSend: sendAtOnce,
      initialQuote: handedQuote,
      onDraftConsumed: consumed,
    } = draftRef.current;
    if (!draft && !handedQuote) return;
    if (draft) aui.composer.setText(draft);
    if (handedQuote) setQuote(handedQuote);
    consumed?.();
    if (draft && sendAtOnce) {
      armSendVoice();
      aui.composer.send();
    }
  }, [aui, armSendVoice, draftKey]);

  // Add to chat: each request lands once. One made before this thread mounted belongs to the
  // chat that was open then.
  const insertSeqRef = useRef(composerInsert?.seq ?? null);
  useEffect(() => {
    if (!composerInsert || composerInsert.seq === insertSeqRef.current) return;
    insertSeqRef.current = composerInsert.seq;
    aui.composer.setText(withFileReference(aui.composer.getState().text, composerInsert.relPath));
  }, [aui, composerInsert]);

  // Open in #room: once the transcript is in, bring your message into view and mark it.
  // Matched by text, newest first; if it is not found the log goes to the bottom.
  // The viewport puts a new transcript at its end and follows it there as it gets a size, so both
  // are off until the message is placed.
  const focusRef = useRef(focusText);
  const [placing, setPlacing] = useState<'waiting' | 'placed' | 'done' | 'end'>(focusText?.trim() ? 'waiting' : 'end');
  useEffect(() => {
    const target = focusRef.current?.trim();
    if (!target || messageCount === 0) return;
    focusRef.current = null;
    const rows = [...ownerDocument.querySelectorAll<HTMLElement>('.wb-log .wb-msg.is-user')].reverse();
    const hit = rows.find((el) => el.textContent?.includes(target));
    setPlacing(hit ? 'placed' : 'end');
    if (!hit) return;
    hit.scrollIntoView?.({ block: 'center' });
    hit.classList.add('is-focused');
    window.setTimeout(() => hit.classList.remove('is-focused'), 2400);
  }, [messageCount, ownerDocument]);
  // Following comes back once the viewport has seen the scroll and the transcript's first size,
  // which both reach it within the next frame.
  useEffect(() => {
    if (placing !== 'placed') return undefined;
    const view = ownerDocument.defaultView ?? window;
    let frame = view.requestAnimationFrame(() => {
      frame = view.requestAnimationFrame(() => setPlacing('done'));
    });
    return () => view.cancelAnimationFrame(frame);
  }, [placing, ownerDocument]);
  const speakerName =
    (live.liveSpeakerSlug
      ? agents.find((a) => a.slug === live.liveSpeakerSlug)?.displayName
      : null) ??
    agent?.displayName ??
    builtinAgentName(agents);

  const knownProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const interrupts = useChatInterrupts({
    sessionId,
    sameChat,
    speakerSlug: live.liveSpeakerSlug ?? agent?.slug ?? BUILTIN_AGENT_FALLBACK.slug,
    knownProjectIds,
  });
  const { approval, chatApprovals, credentialRequest } = interrupts;

  // In a project's channel, agents outside the project can't be @-mentioned (quiet start decision 8).
  const mentionableAgents = useMemo(() => {
    const projectId = channel?.projectId ?? null;
    if (!projectId) return agents;
    const project = projects.find((p) => p.id === projectId) ?? { id: projectId };
    return agents.filter((a) => agentInProject(projectAgents, project, a, agents));
  }, [agents, channel, projects, projectAgents]);
  const memberAgents = useMemo(() => {
    if (!channel) return [];
    return mentionableAgents.filter((a) => channel.memberSlugs.includes(a.slug));
  }, [mentionableAgents, channel]);

  // Composer-derived values are read from the store with narrow selectors, never
  // mirrored into local state from input events: a state update inside the input
  // event re-renders the textarea with the store's previous text, which resets
  // the DOM value and throws the caret to the end.
  const addressingMembers = useAuiState(
    (s) =>
      isChannel &&
      memberAgents.length > 0 &&
      parseMemberMentions(s.composer.text, memberAgents).length > 0
  );

  const mention = useMentionMenu({
    inputRef,
    agents: mentionableAgents,
    channel,
    isChannel,
    activeProject,
    sessionId,
    onAddChannelMember,
  });

  const inference = useChatInference({
    sessionId,
    sameChat,
    send: sendNow,
    project: activeProject,
    patchInference,
    takeNewChatWritingVoice: chatVoice.takeForNewChat,
  });
  const voiceAgent = agent ?? agents.find((a) => a.builtIn) ?? null;
  const { keep: keepChatVoice } = chatVoice;
  const command = useCommandMenu({
    voices,
    enabled: true,
    onPick: useCallback(
      (picked: { id: string }, keepIt: boolean) => {
        if (keepIt) void keepChatVoice(picked.id);
        else setVoiceChip(picked.id);
      },
      [keepChatVoice]
    ),
  });
  shareModelRef.current = inference.modelId;
  const { offlinePrompt } = inference;

  const phaseLine = formatPhaseLine({
    phase,
    elapsedSec: phaseEvent?.elapsedSec,
    toolName: phaseEvent?.toolName,
    toolTurn: phaseEvent?.toolTurn,
    maxTurns: phaseEvent?.maxTurns,
    visibleTokens: phaseEvent?.visibleTokens,
    avgTps: usage?.avgTps,
    sharedUnavailable: phaseEvent?.sharedUnavailable,
    recovery: phaseEvent?.recovery,
  });

  // Starters fill the composer for editing; they never send on their own.
  const fillComposer = useCallback(
    (text: string) => {
      aui.composer.setText(text);
      const el = inputRef.current;
      el?.focus();
      el?.setSelectionRange(text.length, text.length);
    },
    [aui]
  );

  const gate = composerGate(
    composerBlockFor({
      cron: isCronSessionSource(source),
      connecting,
      restarting: phase === 'restarting',
      credential: Boolean(credentialRequest),
      approval: Boolean(approval),
      question: Boolean(interrupts.clarifyRequest),
      offline: offlinePrompt,
      private: inference.privateRefused,
    })
  );

  /** Checks shared by Enter and the Send button; false when nothing may go out yet. */
  const prepareSend = useCallback((): boolean => {
    if (!gate.canSend) return false;
    if (!inference.checkReachable()) return false;
    applyQuote();
    return true;
  }, [applyQuote, gate.canSend, inference.checkReachable]);


  const onDismissDraft = useCallback(
    (key: string) => setDismissedDrafts((prev) => new Set(prev).add(key)),
    []
  );
  // The parent passes fresh callbacks each render; route them through refs so
  // the message context (and every rendered message) stays put.
  const draftHandlersRef = useRef({ onCreateAgentFromDraft, onEditAgentDraft, onApplySoulDraft, onReviewSoulDraft });
  draftHandlersRef.current = { onCreateAgentFromDraft, onEditAgentDraft, onApplySoulDraft, onReviewSoulDraft };
  const onCreateDraft = useCallback(
    (payload: AgentDraftProposal) => draftHandlersRef.current.onCreateAgentFromDraft?.(payload),
    []
  );
  const hasSoulHandlers = Boolean(onApplySoulDraft && onReviewSoulDraft);
  const applySoulDraft = useCallback(
    async (payload: SoulDraftApply): Promise<SoulDraftApplyResult> =>
      (await draftHandlersRef.current.onApplySoulDraft?.(payload)) ?? 'failed',
    []
  );
  const reviewSoulDraft = useCallback(
    (slug: string, soul: string) => draftHandlersRef.current.onReviewSoulDraft?.(slug, soul),
    []
  );
  const onEditDraft = useCallback(
    (payload: AgentDraftProposal) => draftHandlersRef.current.onEditAgentDraft?.(payload),
    []
  );
  const turnNoteContext = useMemo(() => ({ chatId: sessionId, sameChat }), [sessionId, sameChat]);

  const assistantMessageContext = useMemo<AssistantMessageContextValue>(
    () => ({
      speakerName,
      agents,
      deletedAgents,
      inRoom: isChannel,
      conversationAgent: isChannel ? null : agent,
      dismissedDrafts,
      onDismissDraft,
      onCreateDraft,
      onEditDraft,
      ...(hasSoulHandlers ? { onApplySoulDraft: applySoulDraft, onReviewSoulDraft: reviewSoulDraft } : {}),
    }),
    [
      speakerName,
      agents,
      deletedAgents,
      agent,
      isChannel,
      dismissedDrafts,
      onDismissDraft,
      onCreateDraft,
      onEditDraft,
      hasSoulHandlers,
      applySoulDraft,
      reviewSoulDraft,
    ]
  );

  const taskCards = useMemo(
    () => ({
      sessionId,
      sameChat,
      agents,
      onOpenTask,
    }),
    [sessionId, sameChat, agents, onOpenTask]
  );

  const leaveCompact = compact?.onOpenInWindow;
  const planCards = useMemo(
    () => ({ sessionId, resolved: inference.resolved, leaveFor: leaveCompact }),
    [sessionId, inference.resolved, leaveCompact]
  );

  // Run control (run-control spec Phase 1): one button in the input's corner sends while
  // idle and stops while a run is in flight. There is no Stop while nothing runs.
  const running = useAuiState((s) => s.thread.isRunning);
  // ADR 0084 §1: an empty chat puts its composer in the middle, under the greeting.
  const threadEmpty = useAuiState((s) => s.thread.isEmpty);
  const centred = threadEmpty && !compact && !isChannel && !connecting;
  // A turn on this chat that this screen is not streaming: started in another window, or
  // before the chat screen remounted. Stop cancels it in main by its request id.
  const chatTurn = findRunningTurn(useRunningTurns(), sessionId, sameChat);
  const backgroundRequestId =
    !running && chatTurn && !isOwnedRunningTurn(chatTurn.requestId) ? chatTurn.requestId : null;
  const stoppable = running || backgroundRequestId !== null;
  const atGate = Boolean(chatTurn?.atGate) && phase !== 'restarting';
  const serverPath = useServerPath();
  /** A cancelled message to take off the screen, once its run has ended. */
  const [dropId, setDropId] = useState<string | null>(null);
  const queueKey = useRunQueueKey(sessionId);
  useReturnedSends(sessionId, queueKey, sameChat, {
    take: (text, voiceId, messageId) => {
      const draft = aui.composer.getState().text;
      if (text) aui.composer.setText(draft.trim() ? `${draft}\n\n${text}` : text);
      if (voiceId) setVoiceChip(voiceId);
      if (messageId) setDropId(messageId);
    },
    lastSentId: () => aui.thread.getState().messages.findLast((m) => m.role === 'user')?.id ?? null,
    empty: () => {
      const text = aui.composer.getState().text;
      const voiceId = voiceChipRef.current;
      aui.composer.setText('');
      return { text, ...(voiceId ? { voiceId } : {}) };
    },
  });
  useDropCancelledMessage(dropId, serverPath);
  const hasDraft = useAuiState((s) => s.composer.text.trim().length > 0);
  const runStartedAtRef = useRef(0);
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (!running) return;
    runStartedAtRef.current = Date.now();
    setAnnouncement('');
  }, [running]);

  const focusInput = useCallback(() => inputRef.current?.focus(), []);
  const runQueue = useRunQueueControl({
    queueKey,
    sameChat,
    stoppable,
    running,
    backgroundRequestId,
    canSend: gate.canSend,
    prepareSend,
    applyQuote,
    focusInput,
    announce: setAnnouncement,
    takeVoiceChip: useCallback(() => {
      const id = voiceChipRef.current;
      setVoiceChip(null);
      return id;
    }, []),
    restoreVoiceChip: setVoiceChip,
  });
  const { pauseQueue, handleKeyDown: handleRunQueueKeyDown } = runQueue;

  // While a list above the composer is open, the composer names it and its active row. The
  // lists' own hooks keep the keys (handleComposerKeyDown below).
  const commandListId = useId();
  const mentionListId = useId();
  const busyListId = useId();
  const composerList = command.showing
    ? { id: commandListId, count: command.items.length, active: command.index }
    : mention.showing
      ? { id: mentionListId, count: mention.items.length, active: mention.index }
      : runQueue.menuIndex !== null
        ? { id: busyListId, count: BUSY_SEND_CHOICES.length, active: runQueue.menuIndex }
        : null;
  const composerNav = useListNavigation({
    id: composerList?.id ?? mentionListId,
    open: composerList !== null,
    count: composerList?.count ?? 0,
    active: composerList?.active ?? -1,
    onActiveChange: () => undefined,
  });
  // A multi-line composer stays a textbox (combobox is for single-line fields), which takes
  // aria-controls, aria-autocomplete and aria-activedescendant but not aria-expanded.
  const { onKeyDown: _navKeys, role: _role, 'aria-expanded': _expanded, ...composerAria } = composerNav.fieldProps;

  const { handleMentionKeyDown } = mention;
  const { handleKeyDown: handleCommandKeyDown } = command;
  const handleComposerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (handleCommandKeyDown(event)) return;
      // Backspace at the very start takes the voice chip off the message.
      const box = event.currentTarget;
      if (
        event.key === 'Backspace' &&
        voiceChipRef.current &&
        box.selectionStart === 0 &&
        box.selectionEnd === 0
      ) {
        event.preventDefault();
        setVoiceChip(null);
        return;
      }
      handleMentionKeyDown(event);
      if (event.defaultPrevented) return;
      // While a reply runs, Enter asks, queues or sends now (run-control spec 2.1).
      if (handleRunQueueKeyDown(event)) return;
      if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) {
        return;
      }
      // When it passes, the composer's own Enter handler runs next and sends.
      if (!prepareSend()) event.preventDefault();
      else if (aui.composer.getState().text.trim()) armSendVoice();
    },
    [aui, armSendVoice, handleCommandKeyDown, handleMentionKeyDown, handleRunQueueKeyDown, prepareSend]
  );

  const { respondApproval, respondCredential, respondClarify, clarifyRequest } = interrupts;
  const stopRun = useCallback(() => {
    // A double-click on Send must not land its second click as Stop.
    if (Date.now() - runStartedAtRef.current < STOP_GUARD_MS) return;
    pauseQueue();
    if (approval?.choices.includes('deny')) void respondApproval('deny');
    if (credentialRequest) void respondCredential({});
    if (clarifyRequest) void respondClarify(undefined);
    if (backgroundRequestId) {
      void window.electronAPI.hermesChat.cancelChat({
        requestId: backgroundRequestId,
        reason: 'stopped',
      });
    } else {
      aui.thread.cancelRun();
    }
    setAnnouncement('Response stopped');
  }, [
    approval,
    aui,
    backgroundRequestId,
    clarifyRequest,
    credentialRequest,
    pauseQueue,
    respondApproval,
    respondClarify,
    respondCredential,
  ]);

  const sendFromButton = useCallback(() => {
    if (!prepareSend()) return;
    armSendVoice();
    aui.composer.send();
    inputRef.current?.focus();
  }, [aui, armSendVoice, prepareSend]);

  // Esc stops a run from anywhere in the chat pane, but only once nothing else claims
  // it: open menus and lists close first, and a text selection's Quote popover clears.
  const onPaneKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !stoppable) return;
      const pane = event.currentTarget;
      if (pane.querySelector('.wb-sel-pop')) {
        event.preventDefault();
        pane.ownerDocument.getSelection()?.removeAllRanges();
        return;
      }
      if (compact) return;
      if (pane.querySelector('[role="menu"], [role="listbox"], [role="dialog"]')) return;
      event.preventDefault();
      stopRun();
    },
    [stoppable, stopRun, compact]
  );

  const isHermesChat = conversationKind === 'hermes';
  const isSideChat = conversationKind === 'side';
  const agentName = agent?.displayName ?? builtinAgentName(agents);
  const waitingForApproval = Boolean(approval);
  const waitingForCredential = Boolean(credentialRequest);
  const composerPhase =
    connecting
      ? 'Connecting folder…'
      : !rpcAvailable && activeProject
        ? 'Folder connected · project RPC unavailable'
        : waitingForCredential
          ? 'Waiting for your answer'
        : waitingForApproval
          ? chatApprovals.length > 1
            ? `Waiting for approval · ${chatApprovals.length}`
            : 'Waiting for approval'
          : atGate
            ? WAITING_FOR_MODEL
            : phaseLine;

  // Files written in a shared folder reach its Circle (shared folders spec, decision 8).
  const sharedFolders = useSharedFoldersOnMac();
  const sharedHint = activeProject ? composerSharedHint(sharedFoldersIn(activeProject.hostPath, sharedFolders)) : null;
  const composerPlaceholder =
    gate.placeholder ??
    (stoppable
      ? runQueue.alwaysQueue
        ? `Enter queues · ${formatModKey('↵', isMacPlatform())} sends now`
        : 'Draft your next message… Enter asks what to do with it'
      : isHermesChat
          ? (compact?.placeholder ?? `Ask ${agentName} anything`)
          : isSideChat
            ? `Message ${agentName} · side chat`
          : isChannel
            ? addressingMembers
              ? `Address #${channel?.slug ?? 'channel'} · Enter wakes mentioned members`
              : `Post to #${channel?.slug ?? 'channel'} · @ to address someone now`
            : agentScope
              ? `Message ${speakerName} ${agentScope.projectName ? `in ${agentScope.projectName}` : 'at Home'}…`
              : `Message ${speakerName}…`);

  const rowIds = useAuiState((s) => (isDm ? rowIdsKey(s.thread.messages) : ''));
  const horizon = useMemo(() => {
    if (!isDm) return null;
    const placed = horizonPlacement(live.historyWindow, rowIds);
    return placed ? { index: placed.index, label: horizonLabel(agentName, placed.window) } : null;
  }, [isDm, live.historyWindow, rowIds, agentName]);
  const contextBudget = isDm ? live.historyWindow?.budget ?? null : null;

  const { inferenceMarks, poolTurns, turnWindows } = inference;
  const fallbackCrossing = useFallbackCrossing(inference.resolved, poolTurns);
  const messageTimes = useAuiState((s) => messageTimesKey(s.thread.messages));
  const replyTimes = useAuiState((s) => replyTimesKey(s.thread.messages));
  const { state: confidential } = useConfidentialState();
  // Which provider wrote each reply a pool answered, and where the chat moved (spec decision 9).
  const poolOwners = useMemo(
    () => poolReplyTurns(poolTurns, turnWindows, replyTimes),
    [poolTurns, turnWindows, replyTimes]
  );
  const poolLines = useMemo(() => {
    const lines = new Map<string, PoolReplyLineView>();
    for (const [id, turn] of poolOwners) {
      lines.set(id, {
        text: CONFIDENTIAL_COPY.servedBy(poolModelName(poolContext(confidential)?.models, turn.modelId), turn.providerName),
        level: turn.level,
      });
    }
    return lines;
  }, [poolOwners, confidential]);
  // Host changes (host access phase 2): one Undo line per turn, after that turn's last reply.
  const hostChanges = useHostChanges(sessionId);
  const turnTimesString = useAuiState((s) => turnTimesKey(s.thread.messages));
  const turnTimes = useMemo(() => parseTurnTimes(turnTimesString), [turnTimesString]);
  // This screen streams a turn, or the chat has one this screen doesn't stream (another window,
  // a background turn): no line for the turn in flight.
  const turnInFlight = running || chatTurn != null;
  const changeMarks = useMemo<TranscriptMark[]>(
    () =>
      hostChanges.turns.flatMap((turn) => {
        const at = turnLineTime(turn, turnTimes, turnInFlight);
        if (!at) return [];
        return [
          {
            id: `host-changes-${turn.turnKey}`,
            at,
            text: '',
            className: 'wb-switch-mark wb-changes-mark',
            node: (
              <TurnChangesLine turn={turn} onUndo={(force) => hostChanges.undoTurn(turn.turnKey, force)} />
            ),
          },
        ];
      }),
    [hostChanges, turnTimes, turnInFlight]
  );
  const placedMarks = useMemo(
    () =>
      placeTranscriptMarks(
        [
          ...changeMarks,
          ...projectMarks.map((mark) => ({
            id: mark.id,
            at: mark.at,
            text: projectMarkText(mark, projects, agentName),
            className: 'wb-switch-mark wb-project-mark',
          })),
          ...inferenceMarks.map((mark): TranscriptMark => {
            // A fallback into a lower zone is a crossing, not a warning (study decisions 2 and 7).
            const crossing = fallbackCrossing(mark);
            if (crossing) {
              return {
                id: mark.id,
                at: mark.at,
                text: crossing.text,
                className: 'wb-crossing-mark',
                node: <CrossingRow zone={crossing.zone} text={crossing.text} />,
              };
            }
            return {
              id: mark.id,
              at: mark.at,
              text:
                mark.kind === 'recovered'
                  ? `Back on ${inferenceMarkLabel(mark)}`
                  : mark.provider === 'peer'
                    ? sharedFallbackMarkText(mark)
                    : mark.kind === 'fell-back'
                      ? `Using ${formatInferenceChipTitle(mark.provider, mark.modelId)} from here, a fallback`
                      : `Switched to ${formatInferenceChipTitle(mark.provider, mark.modelId)}`,
              className: `wb-switch-mark wb-model-mark${mark.kind === 'fell-back' ? ' is-fallback' : ''}`,
            };
          }),
          ...chatVoice.marks.map((mark) => ({
            id: mark.id,
            at: mark.at,
            text:
              mark.kind === 'kept' && mark.voiceName
                ? `Writing in ${mark.voiceName} from here`
                : `Back to ${agentName}'s voice from here`,
            className: 'wb-switch-mark wb-voice-mark',
          })),
        ],
        messageTimes
      ),
    [changeMarks, projectMarks, inferenceMarks, fallbackCrossing, chatVoice.marks, projects, agentName, messageTimes]
  );
  const transcriptMarks = useMemo(
    () =>
      mergePlacedMarks(
        mergePlacedMarks(
          placedMarks,
          poolMoveMarks(poolOwners, replyTimes, (turn) => CONFIDENTIAL_COPY.tookOver(turn.providerName, turn.moved))
        ),
        poolLevelMarks(poolOwners, replyTimes, (turn, previous) =>
          CONFIDENTIAL_COPY.levelChanged(turn.providerName, turn, previous)
        )
      ),
    [placedMarks, poolOwners, replyTimes]
  );

  return (
    <ThreadPrimitive.Root
      className={`relative flex h-full min-h-0 flex-col${centred ? ' wb-thread-centred' : ''}`}
      onKeyDown={onPaneKeyDown}
      // The open chat's id, for test runs to check which chat they act on. Nothing else.
      data-chat={sessionId ?? undefined}
    >
      <DmTabsFrame
        tabs={!compact && isDm ? dmTabs : null}
        head={compact ? null : <ThreadHead
        kind={conversationKind}
        threadTitle={threadTitle}
        agent={agent}
        agents={agents}
        channel={channel}
        startedAt={startedAt}
        sessionId={sessionId}
        filed={filed}
        branchedFrom={branchedFrom}
        onMoveProject={onMoveProject}
        moveDisabledReason={moveDisabledReason}
        onMakeChannel={onMakeChannel}
        onRenameChannel={onRenameChannel}
        onDeleteChannel={onDeleteChannel}
        onDeleteChat={onDeleteChat}
        onNewChat={onNewChat}
        onOpenAgentDm={onOpenAgentDm}
        onAddAgentToChannel={onAddAgentToChannel}
        dmTabs={dmTabs}
      />}
      >

      {isDm && findOpen ? <DmFindBar onClose={closeFind} /> : null}

      <HtmlPreviewSheet
        containerPath={previewPath}
        onClose={() => setPreviewPath(null)}
        reveal={revealPreview}
      />

      {notice && !showBranchToast ? (
        <div className="wb-toast" role="status">
          {notice}
        </div>
      ) : null}

      {showBranchToast && branchedFrom ? (
        <div className="wb-toast" role="status">
          {BRANCHED}
          <button type="button" onClick={branchedFrom.onOpenParent}>
            Go back
          </button>
        </div>
      ) : null}

      <ContextMeter usage={usage} categories={live.contextCategories} />

      <TurnNoteContext.Provider value={turnNoteContext}>
      <TranscriptMarksContext.Provider value={transcriptMarks}>
      <PoolReplyLinesContext.Provider value={poolLines}>
      <ThreadPrimitive.Viewport
        className="wb-log"
        role="log"
        aria-label="Transcript"
        scrollToBottomOnInitialize={placing === 'end'}
        autoScroll={placing === 'waiting' || placing === 'placed' ? false : undefined}
      >
        <ThreadPrimitive.Empty>
          <ThreadEmpty
            connecting={connecting}
            channelSlug={isChannel ? channel?.slug ?? 'channel' : null}
            project={activeProject}
            onStarter={fillComposer}
            centred={centred}
          />
        </ThreadPrimitive.Empty>

        {isDm && agentScope ? <AgentScopeNote agentName={agentName} scope={agentScope} /> : null}
        {isDm ? <DmLogHead startedAt={startedAt} onSearch={() => setFindOpen(true)} /> : null}

        <TaskCardsContext.Provider value={taskCards}>
        <PlanCardsContext.Provider value={planCards}>
        <DmHorizonContext.Provider value={horizon}>
        <AssistantMessageContext.Provider value={assistantMessageContext}>
          {/* Channel posts live in Boundary's overlay, not the Hermes transcript (spec Phase 2). */}
          <RewindAllowedContext.Provider value={!isChannel}>
            <BranchContext.Provider value={isChannel ? null : (onBranch ?? null)}>
              <BranchMarkContext.Provider value={branchMark}>
                <ReplyExtrasContext.Provider value={replyExtras}>
                  <ProjectFilesContext.Provider value={projectFiles}>
                    <Profiler id="thread:messages" onRender={onReactRender}>
                      <ThreadPrimitive.Messages components={MESSAGE_COMPONENTS} />
                    </Profiler>
                  </ProjectFilesContext.Provider>
                </ReplyExtrasContext.Provider>
                <BranchMarkAtEnd />
              </BranchMarkContext.Provider>
            </BranchContext.Provider>
          </RewindAllowedContext.Provider>
        </AssistantMessageContext.Provider>
        </DmHorizonContext.Provider>

        <FinishedTasksNote />
        </PlanCardsContext.Provider>
        </TaskCardsContext.Provider>

        <BackgroundTurnNote speakerName={speakerName} />

        <TranscriptMarksAtEnd />

        <LiveTurnView
          // Drawn as preparing, but the tool cards stay: they follow the turn's own phase.
          phase={atGate ? 'preparing' : phase}
          phaseLine={atGate ? WAITING_FOR_MODEL : phaseLine}
          toolCards={live.visibleToolCards}
          onToggleTool={live.toggleToolCard}
          codingTasks={live.codingTasks}
          project={activeProject}
          onNotice={setNotice}
          setupOfferChatId={setupOffer?.chatId ?? null}
          statsRows={live.statsRows}
          heldLine={
            <LiveHeldLine turn={chatTurn} phaseEvent={phaseEvent} sessionId={sessionId} resolveChat={resolveChat} />
          }
        />
      </ThreadPrimitive.Viewport>
      </PoolReplyLinesContext.Provider>
      </TranscriptMarksContext.Provider>
      </TurnNoteContext.Provider>

      <ThreadInterrupts
        interrupts={interrupts}
        projects={projects}
        onFollowUp={sendNow}
        onOpenInWindow={compact?.onOpenInWindow}
        openInWindowLabel={compact?.openLabel}
        askerName={speakerName}
      />

      <div
        className={`wb-composer${gate.inputLocked ? ' is-locked' : ''}`}
      >
        {command.showing ? (
          <CommandMenu
            listId={commandListId}
            optionId={composerNav.optionId}
            query={command.query}
            items={command.items}
            index={command.index}
            agentVoiceId={voiceAgent?.chatRepliesVoiceId ?? null}
            agentName={agentName}
            onPick={command.pick}
          />
        ) : mention.showing ? (
          <MentionMenu
            listId={mentionListId}
            optionId={composerNav.optionId}
            items={mention.items}
            index={mention.index}
            onPick={mention.insertMention}
          />
        ) : null}

        <SelectionQuote onQuote={onQuote} onCheck={onCheckReply} />
        <Profiler id="thread:composer" onRender={onReactRender}>
          <ComposerPrimitive.Root>
            <EarlierVersionNotice />
            {quote ? (
              <div className="wb-quote">
                <p>{quote}</p>
                <Button
                  type="button"
                  variant="quiet"
                  size="icon-xs"
                  aria-label="Remove quote"
                  onClick={() => setQuote(null)}
                >
                  ×
                </Button>
              </div>
            ) : null}
            {offlinePrompt ? (
              <div className="wb-offline-prompt">
                <p>Local model unreachable. Retry, or send this message via OpenRouter?</p>
                <div className="wb-offline-actions">
                  <Button variant="secondary" size="sm" type="button" onClick={() => void inference.retryLocal()}>
                    Retry local
                  </Button>
                  {inference.openRouterConfigured ? (
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      onClick={() => void inference.sendViaOpenRouter()}
                    >
                      Send via OpenRouter
                    </Button>
                  ) : null}
                </div>
                {inference.sendWithError ? (
                  <p className="wb-pool-stop-error" role="alert">
                    {inference.sendWithError}
                  </p>
                ) : null}
              </div>
            ) : null}
            {inference.privateRefused && inference.poolStop ? (
              <PoolStopPrompt
                stop={inference.poolStop}
                localModelId={inference.localModelId}
                onAllowLevelB={inference.allowLevelB ? () => void inference.allowLevelB?.() : undefined}
                onUseLocal={() => void inference.sendViaLocal()}
                busy={inference.allowingLevelB}
                error={inference.allowLevelBError ?? inference.sendWithError}
              />
            ) : inference.privateRefused ? (
              <div className="wb-offline-prompt" role="alert">
                <p>
                  This project is private and this chat’s model isn’t, so nothing can be sent.{' '}
                  {inference.localModelId
                    ? 'Use your local model here, or pin one for the project.'
                    : NO_LOCAL_MODEL_TEXT}
                </p>
                {inference.localModelId ? (
                  <div className="wb-offline-actions">
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      onClick={() => void inference.sendViaLocal()}
                    >
                      Send with {formatInferenceChipTitle('local', inference.localModelId)}
                    </Button>
                  </div>
                ) : null}
                {inference.sendWithError ? (
                  <p className="wb-pool-stop-error">{inference.sendWithError}</p>
                ) : null}
              </div>
            ) : null}
            <QueueChips {...runQueue.chips} />
            <ComposerZoneLine
              sessionId={sessionId}
              resolved={inference.resolved}
              poolTurns={inference.poolTurns}
              toolsEnabled={toolsEnabled}
            />
            <ComposerFileChips />
            <div className="wb-input-box">
              {runQueue.menuIndex !== null ? (
                <BusySendMenu
                  listId={busyListId}
                  optionId={composerNav.optionId}
                  agentName={speakerName}
                  activeIndex={runQueue.menuIndex}
                  alwaysQueue={runQueue.alwaysQueue}
                  onPick={runQueue.pick}
                  onAlwaysQueueChange={runQueue.setAlwaysQueue}
                />
              ) : null}
              {voiceChip ? (
                <MessageVoiceChip
                  name={voices.find((v) => v.id === voiceChip)?.name ?? voiceChip}
                  onKeep={() => {
                    void keepChatVoice(voiceChip);
                    setVoiceChip(null);
                  }}
                  onRemove={() => setVoiceChip(null)}
                />
              ) : null}
              <ComposerPrimitive.Input
                ref={inputRef as never}
                rows={2}
                placeholder={composerPlaceholder}
                disabled={gate.inputLocked}
                // The pane owns Esc (onPaneKeyDown): open lists close first, and the
                // double-click guard applies. The input's own Esc-cancel skips both.
                cancelOnEscape={false}
                {...composerAria}
                onKeyDown={handleComposerKeyDown}
                title={mention.showing ? 'Enter to select mention · Esc to dismiss' : gate.title}
              />
              {stoppable || !gate.hideIdleRunButton ? (
                <RunButton
                  running={stoppable}
                  held={Boolean(approval || credentialRequest)}
                  canSend={hasDraft && gate.canSend}
                  onSend={sendFromButton}
                  onStop={stopRun}
                />
              ) : null}
            </div>
            <div className="wb-cluster">
              {compact ? null : isDm && agentScope?.projectName ? (
                // A project thread works in its project's folders and can't move (decision 9).
                <span
                  className="wb-chip is-fixed"
                  title={`${agentName}'s thread in ${agentScope.projectName} works in this project's folders.`}
                >
                  <ProjectGlyph project={activeProject} inline size={12} />
                  <b>{agentScope.projectName}</b>
                  {activeProject ? <span className="mono">{abbreviateHome(activeProject.hostPath)}</span> : null}
                </span>
              ) : onMoveProject && (isDm || messageCount > 0) ? (
                <button
                  type="button"
                  className="wb-chip"
                  disabled={connecting || Boolean(moveDisabledReason)}
                  title={
                    moveDisabledReason ??
                    (isDm
                      ? `The folder ${agentName} works in. Changes are marked in the thread.`
                      : `This chat lives in ${activeProject?.name ?? 'Home'}. Move it to work in another folder.`)
                  }
                  onClick={onMoveProject}
                >
                  {isDm ? <span className="wb-chip-prefix">Works in</span> : null}
                  <ProjectGlyph project={activeProject} inline size={12} />
                  {activeProject ? (
                    <>
                      <b>{activeProject.name}</b>
                      <span className="mono">{abbreviateHome(activeProject.hostPath)}</span>
                    </>
                  ) : (
                    'Home'
                  )}
                </button>
              ) : (
                <ProjectPicker
                  variant="chip"
                  projects={projects}
                  activeProjectId={activeProjectId}
                  connecting={connecting || Boolean(moveDisabledReason)}
                  triggerLabel="Where this chat lives"
                  menuTitle="Start this chat in"
                  onSelectProject={onSelectProject}
                  onClearProject={onClearProject}
                  onNewProject={onNewProject}
                />
              )}
              <InferenceChip
                sessionId={sessionId}
                disabled={gate.block === 'connecting' || gate.block === 'restarting'}
                applying={phase === 'restarting'}
                projectInferenceKey={projectInferenceKey(activeProject)}
                resolved={inference.resolved}
                pending={inference.pending}
                marks={inference.inferenceMarks}
                poolTurns={inference.poolTurns}
                refresh={inference.refresh}
              />
              <HostAccessChip />
              {chatVoice.voiceId && chatVoice.voiceName ? (
                <KeptVoiceChip
                  name={chatVoice.voiceName}
                  voiceId={chatVoice.voiceId}
                  voices={voices}
                  agentName={agentName}
                  onKeep={(id) => void keepChatVoice(id)}
                />
              ) : null}
              {contextBudget != null ? (
                <DmContextChip budget={contextBudget} agentName={agentName} />
              ) : null}
              <button
                type="button"
                className="wb-chip"
                aria-label="Mention"
                disabled={connecting}
                onClick={mention.openFromChip}
              >
                @
              </button>
              {composerPhase ? (
                <span
                  className={`wb-phase-slot${livePhase || waitingForApproval ? ' is-live' : ''}`}
                  title={typeof composerPhase === 'string' ? composerPhase : undefined}
                >
                  {composerPhase}
                </span>
              ) : null}
              <label className="wb-toggle">
                Tools
                <Switch checked={toolsEnabled} onChange={onToolsEnabledChange} />
              </label>
            </div>
            {sharedHint ? <p className="wb-composer-shared">{sharedHint}</p> : null}
          </ComposerPrimitive.Root>
        </Profiler>
      </div>
      {centred ? (
        <div className="wb-empty-after">
          <ThreadStarters project={activeProject} onStarter={fillComposer} />
          {isHermesChat && onAddCodingFolder ? (
            <GetStartedList onAddCodingFolder={onAddCodingFolder} />
          ) : null}
        </div>
      ) : null}
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      </DmTabsFrame>
    </ThreadPrimitive.Root>
  );
};
