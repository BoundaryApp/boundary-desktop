import React, { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActionBarPrimitive, ErrorPrimitive, MessagePrimitive } from '@assistant-ui/react';
import { useAuiState } from '@assistant-ui/store';
import { useOwnerDocument } from '@boundaryapp/ui/ownerDocument';
import { Streamdown } from 'streamdown';
import type { AgentDraftProposal, AgentProfile, DeletedAgent } from '../../../shared/types/hermesAgentTypes';
import { BUILTIN_AGENT_FALLBACK, nameOfAgent } from '../../../shared/hermesAgentIdentity';
import { escapeUnknownTags, splitLeadingQuote } from '../../../shared/markdownText';
import {
  AssistantMessageActions,
  BranchMarkBefore,
  ReplyEnding,
  ReplyFiles,
  UserEditComposer,
  UserMessageActions,
} from './MessageActions';
import { FiledTaskCards } from './TaskCards';
import { PlanCards } from './PlanCard';
import { LiveNoReplyNote, UnansweredNote } from './TurnNotes';
import { DayDividerWithMarks } from './TranscriptMarks';
import { PoolReplyLine } from './PoolReplyLine';
import { TurnCrossingLine } from './CrossingLine';
import { AgentMark } from './ConversationMark';
import { DmHorizonMark, useBeyondHorizon } from './DmThreadTools';
import { type DraftKind, parseAgentDraft, parseSoulDraft, stripDraftFences } from './agentDraft';
import type { SpeakerSegment } from './speakerSegments';
import { messageCustom, useMessageCustom } from './messageCustom';
import { usePacedText } from './usePacedText';
import { RETRY_REPLY, replyVoiceLine } from './chatLabels';
import { Button } from '@boundaryapp/ui/button';

// The transcript's message components. They must keep a stable identity:
// ThreadPrimitive.Messages compares them by reference and remounts every message when they change.

export interface AssistantMessageContextValue {
  speakerName: string;
  /** For naming a reply's own speaker (rooms record one per turn). */
  agents: AgentProfile[];
  /** For naming the replies of agents since deleted. */
  deletedAgents?: DeletedAgent[];
  /** In a room every speaker line carries its mark, since several agents speak. */
  inRoom: boolean;
  /** The agent of a DM or Hermes chat; null in a room. */
  conversationAgent?: AgentProfile | null;
  dismissedDrafts: Set<string>;
  onDismissDraft: (key: string) => void;
  onCreateDraft?: (payload: AgentDraftProposal) => void;
  onEditDraft?: (payload: AgentDraftProposal) => void;
  /**
   * Writes a soul-draft card's soul when the target's soul still has the hash the card read
   * (ADR 0075 §6). The soul-draft card renders only where both soul handlers are passed.
   */
  onApplySoulDraft?: (payload: SoulDraftApply) => Promise<SoulDraftApplyResult>;
  /** Opens the soul sheet with the proposal filled in. */
  onReviewSoulDraft?: (slug: string, soul: string) => void;
}

export interface SoulDraftApply {
  slug: string;
  soul: string;
  baseHash: string;
}

export type SoulDraftApplyResult = 'applied' | 'conflict' | 'failed';

/** A short, stable key for a proposed soul's whole text (FNV-1a). */
function soulTextKey(soul: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < soul.length; i += 1) {
    h ^= soul.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * The target's soul hash each proposal first saw, and the proposals applied, by card key. Kept
 * for the app's run, so a card that mounts again (the chat reopened) still guards against edits
 * made since it first rendered, and an applied card stays applied.
 */
const firstSoulHashes = new Map<string, string>();
const appliedSoulDrafts = new Set<string>();

/** Forget what soul-draft cards saw, between tests. */
export function resetSoulDraftCardsForTests(): void {
  firstSoulHashes.clear();
  appliedSoulDrafts.clear();
}

/** Lines of a proposed soul shown before Show more. */
const SOUL_PREVIEW_LINES = 6;

/** A proposed soul's first lines, with the rest behind Show more. */
const SoulPreview: React.FC<{ soul: string }> = ({ soul }) => {
  const [open, setOpen] = useState(false);
  const lines = soul.split('\n');
  const long = lines.length > SOUL_PREVIEW_LINES;
  return (
    <>
      <pre className="wb-draft-soul">{long && !open ? lines.slice(0, SOUL_PREVIEW_LINES).join('\n') : soul}</pre>
      {long ? (
        <button type="button" className="wb-show-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? 'Show less' : 'Show more'}
        </button>
      ) : null}
    </>
  );
};

/**
 * A soul-draft block as a card (ADR 0075 §6). It reads the target's soul hash once, when it first
 * renders, and Apply sends that hash, so a soul changed since then isn't overwritten: the card
 * says so and offers Review, which shows the whole text.
 */
const SoulDraftCard: React.FC<{
  agent: AgentProfile;
  soul: string;
  cardKey: string;
  onApply: (payload: SoulDraftApply) => Promise<SoulDraftApplyResult>;
  onReview: (slug: string, soul: string) => void;
  onDismiss: () => void;
}> = ({ agent, soul, cardKey, onApply, onReview, onDismiss }) => {
  const [hash, setHash] = useState<string | null>(() => firstSoulHashes.get(cardKey) ?? null);
  const [state, setState] = useState<'idle' | 'applying' | SoulDraftApplyResult>(() =>
    appliedSoulDrafts.has(cardKey) ? 'applied' : 'idle'
  );
  const [readFailed, setReadFailed] = useState(false);
  const slug = agent.slug;
  useEffect(() => {
    if (firstSoulHashes.has(cardKey)) return undefined;
    let cancelled = false;
    // Without the current hash Apply can't guard against overwriting, so it stays off.
    window.electronAPI.agents.readSoul({ slug }).then(
      (result) => {
        if (cancelled) return;
        if (!result.success) {
          setReadFailed(true);
          return;
        }
        const first = firstSoulHashes.get(cardKey) ?? result.hash ?? '';
        firstSoulHashes.set(cardKey, first);
        setHash(first);
      },
      () => {
        if (!cancelled) setReadFailed(true);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [slug, cardKey]);
  const apply = () => {
    if (hash === null) return;
    setState('applying');
    void onApply({ slug, soul, baseHash: hash }).then(
      (result) => {
        if (result === 'applied') appliedSoulDrafts.add(cardKey);
        setState(result);
      },
      () => setState('failed')
    );
  };
  return (
    <div className="wb-draft-card">
      <div className="wb-sheet-kicker">Proposed soul</div>
      <h3>New soul for {agent.displayName}</h3>
      <SoulPreview soul={soul} />
      {readFailed && hash === null && state === 'idle' ? (
        <p className="wb-hint">Couldn’t read the current soul, so Apply is off. Use Review.</p>
      ) : null}
      {state === 'applied' ? <p className="wb-hint">Applied. New chats use it.</p> : null}
      {state === 'conflict' ? <p className="wb-hint">SOUL.md changed since this was proposed.</p> : null}
      {state === 'failed' ? <p className="wb-hint">Couldn’t apply it. Try Review.</p> : null}
      {state === 'applied' ? null : (
        <div className="wb-draft-actions">
          {state === 'conflict' ? null : (
            <Button
              variant="primary"
              block
              type="button"
              disabled={hash === null || state === 'applying'}
              onClick={apply}
            >
              Apply
            </Button>
          )}
          <Button variant="secondary" block type="button" onClick={() => onReview(slug, soul)}>
            Review
          </Button>
          <Button variant="secondary" size="sm" type="button" onClick={onDismiss}>
            Dismiss
          </Button>
        </div>
      )}
    </div>
  );
};

export const AssistantMessageContext = createContext<AssistantMessageContextValue>({
  speakerName: BUILTIN_AGENT_FALLBACK.displayName,
  agents: [],
  inRoom: false,
  dismissedDrafts: new Set(),
  onDismissDraft: () => undefined,
});

/**
 * A prompt as sent. One that starts with a quote (Quote in reply, spec Phase 4) shows the
 * quote as a block above the text; anything else renders like assistant-ui's default.
 */
const UserText: React.FC<{ text: string }> = ({ text }) => {
  const { quote, body } = splitLeadingQuote(text);
  return (
    <>
      {quote ? <blockquote className="wb-user-quote">{quote}</blockquote> : null}
      {body ? <p style={{ whiteSpace: 'pre-line' }}>{body}</p> : null}
    </>
  );
};

const USER_CONTENT_COMPONENTS = { Text: UserText };

/** Prompts taller than this many lines collapse (ADR 0021 follow-up for long pastes)… */
const COLLAPSE_AFTER_LINES = 16;

/**
 * A prompt bubble. Long pastes collapse to 12 lines behind "Show more", so a pasted
 * document does not fill the log; Copy and Edit still use the whole text.
 */
const UserBubble: React.FC = () => {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return undefined;
    const measure = () => {
      const line = parseFloat(getComputedStyle(body).lineHeight) || 23;
      setOverflowing(body.scrollHeight > line * COLLAPSE_AFTER_LINES);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  const collapsed = overflowing && !expanded;
  return (
    <div className={`wb-bubble${collapsed ? ' is-collapsed' : ''}`}>
      <div className="wb-bubble-body" ref={bodyRef}>
        <MessagePrimitive.Content components={USER_CONTENT_COMPONENTS} />
      </div>
      {overflowing ? (
        <button
          type="button"
          className="wb-show-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      ) : null}
    </div>
  );
};

// ADR 0021: your turns hug the right edge with no "You" label; alignment says who spoke.
const UserMessage: React.FC = () => {
  const { speakerName, inRoom } = useContext(AssistantMessageContext);
  const messageId = useAuiState((s) => s.message.id);
  return (
    <MessagePrimitive.Root
      className={`wb-msg is-user${useBeyondHorizon() ? ' is-beyond-horizon' : ''}`}
      data-message-id={messageId}
    >
      <BranchMarkBefore />
      <DmHorizonMark />
      <DayDividerWithMarks />
      <UserBubble />
      <UserMessageActions />
      <UnansweredNote speakerName={speakerName} inRoom={inRoom} />
      {/* A turn that ended on the plan with no reply text: see `plansProposed`. */}
      <PlanCards />
    </MessagePrimitive.Root>
  );
};

/** Word fade for paced text; Streamdown leaves code, math and the like unanimated. */
const REVEAL_ANIMATION = { animation: 'fadeIn', sep: 'word', duration: 150 } as const;

/**
 * `streaming` says whether this text is still growing; it defaults to the message's
 * running state. A room wake's earlier speakers are done while the message still runs.
 */
const AssistantText: React.FC<{
  text: string;
  streaming?: boolean;
  /** A room wake's section: its own speaker, the target of a soul-draft with no `agent:` line. */
  sectionAgent?: AgentProfile | null;
}> = ({ text, streaming, sectionAgent }) => {
  // Its link, code and table overlays draw where the reply is, the desktop panel included.
  const overlayRoot = useOwnerDocument().body;
  const { dismissedDrafts, onDismissDraft, onCreateDraft, onEditDraft, onApplySoulDraft, onReviewSoulDraft, agents } =
    useContext(AssistantMessageContext);
  const speakerAgent = useSoulDraftSpeaker(sectionAgent);
  const messageRunning = useAuiState((s) => s.message.status?.type === 'running');
  const paced = usePacedText(text, streaming ?? messageRunning);
  const draft = useMemo(() => parseAgentDraft(text), [text]);
  // A soul-draft names an agent Boundary created, or none for the agent that wrote it. One that
  // names nobody here, or shows where its owner can't act, stays as text.
  const soulDraft = useMemo(() => {
    if (!onApplySoulDraft || !onReviewSoulDraft) return null;
    const parsed = parseSoulDraft(text);
    if (!parsed) return null;
    const handle = parsed.agentHandle?.toLowerCase();
    const target = handle
      ? agents.find((a) => !a.builtIn && (a.handle.toLowerCase() === handle || a.slug === handle))
      : speakerAgent;
    return target ? { agent: target, soul: parsed.soul } : null;
  }, [text, agents, speakerAgent, onApplySoulDraft, onReviewSoulDraft]);
  // Invented tags such as <action>/<result> would be stripped silently; show them as text.
  // A parsed draft shows as the card, so its raw fence is left out (ADR 0010 §6).
  const rendered = useMemo(() => {
    const kinds: DraftKind[] = [...(draft ? (['agent-draft'] as const) : []), ...(soulDraft ? (['soul-draft'] as const) : [])];
    return escapeUnknownTags(kinds.length ? stripDraftFences(paced.text, kinds) : paced.text);
  }, [draft, soulDraft, paced.text]);
  const draftKey = draft
    ? `${draft.displayName}:${draft.handle}:${draft.role.slice(0, 40)}`
    : '';
  const soulKey = soulDraft ? `soul:${soulDraft.agent.slug}:${soulTextKey(soulDraft.soul)}` : '';
  // The card waits for the reveal, so it never shows ahead of the text it follows.
  const showDraft = Boolean(draft) && draftKey && !paced.pacing && !dismissedDrafts.has(draftKey);
  const showSoulDraft = Boolean(soulDraft) && !paced.pacing && !dismissedDrafts.has(soulKey);
  return (
    <>
      <Streamdown
        className="wb-streamdown"
        portal={overlayRoot}
        isAnimating={paced.pacing}
        {...(paced.pacing ? { animated: REVEAL_ANIMATION } : {})}
      >
        {rendered}
      </Streamdown>
      {showDraft && draft ? (
        <div className="wb-draft-card">
          <div className="wb-sheet-kicker">Proposed agent</div>
          <h3>{draft.displayName}</h3>
          <div className="handle mono">
            @{draft.handle}
          </div>
          <p>{draft.role}</p>
          {draft.soul ? <SoulPreview soul={draft.soul} /> : null}
          <p className="wb-hint" style={{ padding: 0 }}>
            Private memory. Shared folder when a project is bound. Not in
            any channel yet.
          </p>
          <div className="wb-draft-actions">
            <Button
              variant="primary"
              block
              type="button"
              onClick={() =>
                onCreateDraft?.({
                  displayName: draft.displayName,
                  handle: draft.handle,
                  role: draft.role,
                  ...(draft.soul ? { soul: draft.soul } : {}),
                })
              }
            >
              Create agent
            </Button>
            <Button
              variant="secondary"
              block
              type="button"
              onClick={() => onEditDraft?.(draft)}
            >
              Edit first
            </Button>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => onDismissDraft(draftKey)}
            >
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
      {showSoulDraft && soulDraft && onApplySoulDraft && onReviewSoulDraft ? (
        <SoulDraftCard
          agent={soulDraft.agent}
          soul={soulDraft.soul}
          cardKey={soulKey}
          onApply={onApplySoulDraft}
          onReview={onReviewSoulDraft}
          onDismiss={() => onDismissDraft(soulKey)}
        />
      ) : null}
    </>
  );
};

const ASSISTANT_CONTENT_COMPONENTS = { Text: AssistantText };

/**
 * Whose soul a soul-draft with no `agent:` line proposes: the section's speaker in a room wake,
 * else the speaker history recorded for the reply, else the agent of a DM or Hermes chat. Never
 * matched by display name, and nobody in a room reply without a recorded speaker.
 */
function useSoulDraftSpeaker(sectionAgent: AgentProfile | null | undefined): AgentProfile | null {
  const { agents, conversationAgent, inRoom } = useContext(AssistantMessageContext);
  const slug = useAuiState((s) => messageCustom(s.message).agentSlug);
  if (sectionAgent !== undefined) return sectionAgent;
  const recorded = slug ? (agents.find((a) => a.slug === slug) ?? null) : null;
  if (recorded) return recorded;
  return inRoom ? null : (conversationAgent ?? null);
}

/** The reply's own speaker when history recorded one, else the conversation's. */
function useReplySpeaker(): { name: string; agent: AgentProfile | null } {
  const { speakerName, agents, deletedAgents } = useContext(AssistantMessageContext);
  const slug = useAuiState((s) => messageCustom(s.message).agentSlug);
  const recorded = slug ? nameOfAgent(slug, agents, deletedAgents) : null;
  if (recorded) return { name: recorded, agent: agents.find((a) => a.slug === slug) ?? null };
  return { name: speakerName, agent: agents.find((a) => a.displayName === speakerName) ?? null };
}

/** A reply's speaker line; in rooms it carries the agent's mark (ADR 0023). */
const WhoLine: React.FC<{ name: string; agent: AgentProfile | null; voiceName?: string }> = ({
  name,
  agent,
  voiceName,
}) => {
  const { inRoom } = useContext(AssistantMessageContext);
  return (
    <div className="wb-who">
      {inRoom && agent ? (
        <AgentMark agent={agent} size={14} />
      ) : null}
      {name}
      {voiceName ? <span className="wb-reply-voice">{replyVoiceLine(voiceName)}</span> : null}
    </div>
  );
};

type SpeakerSection = SpeakerSegment & { name: string; agent: AgentProfile | null };

/** Each agent's part of a live room wake, named like a reply of its own (ADR 0010 §1). */
function useSpeakerSections(): SpeakerSection[] | null {
  const { speakerName, agents, deletedAgents } = useContext(AssistantMessageContext);
  const { segments } = useMessageCustom();
  // A wake one agent answered alone reads as a plain reply.
  if (!segments || segments.length < 2) return null;
  return segments.map((segment) => {
    const agent = agents.find((a) => a.slug === segment.agentSlug) ?? null;
    const name = segment.agentSlug ? nameOfAgent(segment.agentSlug, agents, deletedAgents) : null;
    return { ...segment, agent, name: name ?? speakerName };
  });
}

const AssistantMessage: React.FC = () => {
  const { name: replySpeakerName, agent: speaker } = useReplySpeaker();
  const sections = useSpeakerSections();
  // A stopped or failed wake ends on its last speaker.
  const speakerName = sections?.at(-1)?.name ?? replySpeakerName;
  const beyondHorizon = useBeyondHorizon();
  const { roomPost } = useMessageCustom();
  const messageId = useAuiState((s) => s.message.id);
  if (roomPost) return null;
  return (
    <MessagePrimitive.Root
      className={`wb-msg is-assistant${beyondHorizon ? ' is-beyond-horizon' : ''}`}
      data-message-id={messageId}
    >
      <BranchMarkBefore />
      <DmHorizonMark />
      <DayDividerWithMarks />
      {sections ? (
        sections.map((section, i) => (
          <div key={i} className={i > 0 ? 'wb-speaker-turn' : undefined}>
            <WhoLine name={section.name} agent={section.agent} voiceName={section.writingVoiceName} />
            <div className="wb-prose">
              <AssistantText
                text={section.text}
                sectionAgent={section.agent}
                streaming={i === sections.length - 1 ? undefined : false}
              />
            </div>
          </div>
        ))
      ) : (
        <>
          <WhoLine name={replySpeakerName} agent={speaker} />
          <div className="wb-prose">
            <MessagePrimitive.Content components={ASSISTANT_CONTENT_COMPONENTS} />
          </div>
        </>
      )}
      <PoolReplyLine />
      <ReplyFiles />
      <FiledTaskCards />
      <PlanCards />
      <ReplyEnding />
      <LiveNoReplyNote speakerName={speakerName} />
      <TurnCrossingLine />
      <MessagePrimitive.Error>
        <ErrorPrimitive.Root className="wb-msg-error" role="alert">
          <ErrorPrimitive.Message />
        </ErrorPrimitive.Root>
        {/* The send never reached Hermes (stack unreachable, decision D3): run it again. */}
        <ActionBarPrimitive.Reload asChild>
          <Button type="button" variant="quiet" size="sm">
            {RETRY_REPLY}
          </Button>
        </ActionBarPrimitive.Reload>
      </MessagePrimitive.Error>
      <AssistantMessageActions />
    </MessagePrimitive.Root>
  );
};

export const MESSAGE_COMPONENTS = { UserMessage, AssistantMessage, EditComposer: UserEditComposer };
