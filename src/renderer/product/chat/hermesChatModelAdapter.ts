import type { ChatModelAdapter, ChatModelRunOptions, ChatModelRunResult, RunConfig } from '@assistant-ui/react';
import type { RunPlan, ServerEntry, ServerPath } from './serverPath';
import { writtenPathsOf } from '../../../shared/hermesToolPaths';
import { filedTaskOf } from '../../../shared/hermesKanbanFiled';
import { proposalOf, type ProposedPlan } from '../../../shared/stepPlans';
import type { KanbanFiledTask } from '../../../shared/types/hermesKanban';
import type { HermesNoReply, HermesRunControl } from '../../../shared/types/hermesChat';
import type { SessionInferenceOverride } from '../../../shared/types/inference';
import { ownRunningTurn, releaseRunningTurn } from './runningTurns';
import { appendSpeakerChunk, joinSpeakerSegments, type SpeakerSegment } from './speakerSegments';
import type { HermesMessageCustom } from './messageCustom';
import { turnCrossings, type TurnToolCall } from '../../../shared/boundaryCrossings';
import { markReplyInterrupted, takeAbortReason } from './runInterrupts';

/** The crossing line's data for a turn's tool calls; nothing when the turn stayed inside. */
function crossingsCustom(calls: readonly TurnToolCall[]): Pick<HermesMessageCustom, 'crossings'> {
  const crossings = turnCrossings(calls);
  return crossings.length > 0 ? { crossings } : {};
}

export const DIVERGED_MESSAGE =
  'This is an earlier version, and Hermes only keeps the latest one. Switch back with ‹ › to continue.';

export const CONTINUE_LATEST_ONLY_MESSAGE = 'Only the latest reply can be continued.';

/**
 * Run config for Continue on a stopped reply (run-control spec 1.7): start a run whose
 * parent is that reply, and the adapter asks Hermes to pick up from its saved partial.
 */
export const CONTINUE_RUN_CONFIG = { custom: { continue: true } } as const;

/**
 * Run config for a message sent from the queue (run-control spec 2.4): main asks Hermes to
 * hold it if the reply ahead of it is still releasing, instead of redirecting that reply.
 */
export const QUEUED_RUN_CONFIG = { custom: { queued: true } } as const;

/**
 * assistant-ui aborts with `detach: true` when the runtime unmounts, and `detach: false`
 * for cancelRun (Stop).
 */
function isDetachAbort(reason: unknown): boolean {
  return (
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { detach?: unknown }).detach === true
  );
}

function toServerEntry(message: {
  id: string;
  role: string;
  content: unknown;
  metadata?: { custom?: Record<string, unknown> };
}): ServerEntry {
  const rowId = message.metadata?.custom?.rowId;
  return {
    id: message.id,
    role: message.role,
    text: messageText(message.content),
    rowId: typeof rowId === 'number' ? rowId : null,
    ...(message.metadata?.custom?.localOnly === true ? { localOnly: true } : {}),
  };
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (part && typeof part === 'object' && 'type' in part && part.type === 'text') {
        return String((part as { text?: string }).text ?? '');
      }
      return '';
    })
    .join('');
}

/** What a send asks of the open chat's screen; the screen registers them (useInferenceSendHandlers). */
export interface InferenceSendHandlers {
  onLocalUnreachable: () => void;
  onPrivateRefused: () => void;
  /** The inference a new chat's first send carries (Send via OpenRouter), taken once. */
  takeNewChatInference: () => SessionInferenceOverride | null;
  /** A writing voice kept for a chat with no session yet (ADR 0056 §6); taken by its first send. */
  takeNewChatWritingVoice: () => string | null;
}


type StartResult = Awaited<ReturnType<typeof window.electronAPI.hermesChat.startChat>>;
type StartRequest = Parameters<typeof window.electronAPI.hermesChat.startChat>[0];

/** What the run asks of main, read from the runtime's run config and checked against the server path. */
function planRun(
  serverPath: ServerPath | null,
  path: ServerEntry[],
  runConfig: RunConfig | undefined
): { plan: RunPlan; queued: boolean; via: HermesRunControl | undefined; writingVoiceId: string | null } {
  const plan = serverPath?.plan(path) ?? { kind: 'append' as const };
  const continuing = runConfig?.custom?.continue === true;
  const queued = runConfig?.custom?.queued === true;
  const via = runConfig?.custom?.via as HermesRunControl | undefined;
  const writingVoiceId =
    typeof runConfig?.custom?.writingVoiceId === 'string' ? runConfig.custom.writingVoiceId : null;
  if (continuing && plan.kind !== 'continue') {
    throw new Error(CONTINUE_LATEST_ONLY_MESSAGE);
  }
  if (plan.kind === 'diverged' || (plan.kind === 'continue' && !continuing)) {
    throw new Error(DIVERGED_MESSAGE);
  }
  return { plan, queued, via, writingVoiceId };
}

function messagesForHermes(messages: ChatModelRunOptions['messages']) {
  return messages
    .map((message) => {
      const role =
        message.role === 'system' || message.role === 'assistant' || message.role === 'user'
          ? message.role
          : 'user';
      return {
        role,
        content: messageText(message.content),
      };
    })
    .filter((message) => message.content.trim().length > 0);
}

/** How the run ends when main did not start the turn. */
export interface StartFailureOutcome {
  /** The send handler that hears about it. */
  effect: 'local-unreachable' | 'private-refused' | null;
  /** The transcript note the run yields; its Retry sends the message again. */
  note: ChatModelRunResult | null;
  /** Thrown instead, when main's error has no note. */
  error: string | null;
}

export function startFailureOutcome(start: StartResult): StartFailureOutcome {
  const unreachableNote = {
    content: [{ type: 'text' as const, text: '' }],
    metadata: {
      custom: {
        noReply: { reason: 'unreachable', error: start.error, ...(start.provider ? { provider: start.provider } : {}) },
      } satisfies HermesMessageCustom,
    },
  };
  if (start.errorCode === 'local-unreachable') {
    return { effect: 'local-unreachable', note: start.sharedUnavailable ? unreachableNote : null, error: null };
  }
  if (start.errorCode === 'provider-unreachable' || start.errorCode === 'apply-failed') {
    return { effect: null, note: unreachableNote, error: null };
  }
  if (start.errorCode === 'private-refused') {
    return { effect: 'private-refused', note: null, error: null };
  }
  return { effect: null, note: null, error: start.error ?? 'Failed to start chat' };
}

/** The turn's stream as the IPC events build it. */
interface TurnState {
  text: string;
  finished: boolean;
  error: string | null;
  /** A refusal with a code, as `startChat` would have answered had the send not waited. */
  refused: StartResult | null;
  noReply: HermesNoReply | null;
  /** When main saw the turn finish, for the reply's pool line before history reloads. */
  endedAt: number | null;
}

/**
 * Owns the turn and listens to its events. Made before startChat: main can send its first
 * events (an inference restart, the first "Preparing…") before it replies.
 */
function createTurnListener(requestId: string) {
  const state: TurnState = { text: '', finished: false, error: null, refused: null, noReply: null, endedAt: null };
  // A room wake streams several agents; each gets its own section (ADR 0010 §1).
  const segments: SpeakerSegment[] = [];
  // Each room speaker's writing voice, from the speaker event (ADR 0056 §7).
  const voiceBySpeaker = new Map<string, string>();
  const speakers = () => {
    const first = segments[0]?.agentSlug;
    const voiceOf = (slug: string | null) => (slug ? voiceBySpeaker.get(slug) : undefined);
    const firstVoice = segments.length === 1 ? voiceOf(segments[0].agentSlug) : undefined;
    return {
      ...(first ? { agentSlug: first } : {}),
      ...(segments.length > 1
        ? {
            segments: segments.map((s) => {
              const voice = voiceOf(s.agentSlug);
              return { ...s, ...(voice ? { writingVoiceName: voice } : {}) };
            }),
          }
        : {}),
      ...(firstVoice ? { writingVoiceName: firstVoice } : {}),
    };
  };
  // Files this turn's write tools touched (the Files line under the reply), and how
  // many tools ran ("No tools used").
  const files: string[] = [];
  const toolsRun = new Set<string>();
  // Each tool the turn started, for the crossing line; args only for their URL host.
  const toolCalls = new Map<string, TurnToolCall>();
  // Kanban tasks the turn filed: task cards under the reply.
  const tasksFiled: KanbanFiledTask[] = [];
  // Plans the turn proposed: plan cards under the reply.
  const plansProposed: ProposedPlan[] = [];
  // This screen shows the turn; a list of running turns must not reload it on end.
  ownRunningTurn(requestId);

  // A held new chat can start in another session than the one the send was answered with.
  let session: { id: string; moved: (id: string) => void } | null = null;

  const waiters: Array<() => void> = [];
  const wake = () => {
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  };
  const finish = () => {
    state.finished = true;
    wake();
  };

  const unsubs = [
    window.electronAPI.hermesChat.onChatPhase((event) => {
      if (event.requestId !== requestId || !event.sessionId || !session || event.sessionId === session.id) return;
      session.id = event.sessionId;
      session.moved(event.sessionId);
    }),
    window.electronAPI.hermesChat.onChatSpeaker((event) => {
      if (event.requestId !== requestId || !event.writingVoiceName) return;
      voiceBySpeaker.set(event.agentSlug, event.writingVoiceName);
    }),
    window.electronAPI.hermesChat.onChatTool((event) => {
      if (event.requestId !== requestId) return;
      if (event.status !== 'generating') {
        const seen = toolCalls.get(event.toolId);
        // `tool.complete` may come without `args`; keep the ones `tool.start` brought.
        toolCalls.set(event.toolId, { name: event.name, args: event.args ?? seen?.args ?? null });
      }
      if (event.status !== 'done') return;
      toolsRun.add(event.toolId);
      for (const path of writtenPathsOf(event.name, event.args ?? null)) {
        if (!files.includes(path)) files.push(path);
      }
      // The result, not the summary: a prose summary of a refused call would file the task.
      const filed = filedTaskOf(event.name, event.args ?? null, event.result ?? event.summary ?? null);
      if (filed) tasksFiled.push(filed);
      // From the arguments alone, since a reloaded transcript has no result to tell a refused call by.
      const call = toolCalls.get(event.toolId);
      const proposal = proposalOf(call?.name, call?.args);
      if (proposal) {
        plansProposed.push({ callId: event.toolId, proposal });
        wake();
      }
    }),
    window.electronAPI.hermesChat.onChatChunk((event) => {
      if (event.requestId !== requestId) return;
      appendSpeakerChunk(segments, event.delta, event.agentSlug);
      state.text = segments.length > 1 ? joinSpeakerSegments(segments) : segments[0].text;
      wake();
    }),
    window.electronAPI.hermesChat.onChatEnd((event) => {
      if (event.requestId !== requestId) return;
      state.noReply = event.noReply ?? null;
      state.endedAt = typeof event.endedAt === 'number' ? event.endedAt : null;
      finish();
    }),
    window.electronAPI.hermesChat.onChatError((event) => {
      if (event.requestId !== requestId) return;
      state.error = event.error;
      state.refused = event.errorCode ? { ...event, success: false } : null;
      finish();
    }),
  ];
  const unsubscribe = () => {
    for (const unsub of unsubs) unsub();
  };

  /**
   * What each update carries besides its text. Plans are in it because a stopped or failed turn has
   * no final reply, and its plan is still in the transcript.
   */
  const liveCustom = () => ({
    ...speakers(),
    ...(plansProposed.length > 0 ? { plansProposed: [...plansProposed] } : {}),
  }) satisfies HermesMessageCustom;

  return {
    state,
    /** Calls `moved` when a later event names another session than `id`. */
    followSession: (id: string, moved: (to: string) => void) => {
      session = { id, moved };
    },
    liveCustom,
    /** What the final reply carries besides its text. */
    replyCustom: (writingVoiceName: string | undefined) =>
      ({
        ...liveCustom(),
        ...(files.length > 0 ? { files: [...files] } : {}),
        ...(tasksFiled.length > 0 ? { tasksFiled: [...tasksFiled] } : {}),
        toolCount: toolsRun.size,
        ...crossingsCustom([...toolCalls.values()]),
        ...(writingVoiceName ? { writingVoiceName } : {}),
      }) satisfies HermesMessageCustom,
    /** Ends the wait without an event (Stop or unmount). */
    finish,
    /** Resolves on the next chunk or the end, at once if the turn is over. */
    changed: () =>
      new Promise<void>((resolve) => {
        if (state.finished) {
          resolve();
          return;
        }
        waiters.push(resolve);
      }),
    unsubscribe,
    /**
     * No turn streams to this screen (failed start, or a room post): stop listening and
     * leave the request unowned, so the running-turns list reloads the chat as before.
     */
    stopListening: () => {
      unsubscribe();
      releaseRunningTurn(requestId);
    },
  };
}

type TurnListener = ReturnType<typeof createTurnListener>;

/** Handles Stop and unmount, including one that landed while startChat was in flight. Returns the cleanup. */
function watchAbort(
  abortSignal: AbortSignal,
  requestId: string,
  assistantMessageId: string | undefined,
  turn: TurnListener
): () => void {
  const onAbort = () => {
    // Unmounting the runtime (leaving the chat or switching chats) detaches it. The
    // turn keeps running in Hermes and its reply loads with the history; only Stop
    // cancels it.
    if (isDetachAbort(abortSignal.reason)) {
      // Whichever screen shows this chat next reloads it when the turn ends.
      releaseRunningTurn(requestId);
    } else {
      // Stop, or Send now (spec 2.3): main notes which once Hermes confirms the stop.
      const { reason, via: cancelVia } = takeAbortReason();
      if (reason === 'interrupted' && assistantMessageId) {
        markReplyInterrupted(assistantMessageId);
      }
      void window.electronAPI.hermesChat.cancelChat({ requestId, reason, via: cancelVia });
    }
    turn.finish();
  };
  abortSignal.addEventListener('abort', onAbort);
  // Stop (or unmount) can land while startChat is still in flight; the abort event
  // has then already fired, so handle it now or Hermes keeps generating.
  if (abortSignal.aborted) onAbort();
  return () => abortSignal.removeEventListener('abort', onAbort);
}

/** Yields the text so far on each chunk, then the final reply unless the turn failed or stopped. */
async function* streamTurn(
  turn: TurnListener,
  abortSignal: AbortSignal,
  writingVoiceName: string | undefined,
  refuse: (start: StartResult) => ChatModelRunResult | null
): AsyncGenerator<ChatModelRunResult, void> {
  const { state } = turn;
  while (!state.finished) {
    const custom = turn.liveCustom();
    if (state.text.length > 0 || custom.plansProposed) {
      yield {
        content: state.text.length > 0 ? [{ type: 'text' as const, text: state.text }] : [],
        metadata: { custom },
      };
    }
    await turn.changed();
  }

  if (state.refused) {
    const note = refuse(state.refused);
    if (note) yield note;
    return;
  }
  if (state.error) {
    throw new Error(state.error);
  }

  if (abortSignal.aborted) {
    return;
  }

  const ending =
    state.noReply && !state.text.trim()
      ? { noReply: state.noReply }
      : state.endedAt !== null
        ? { turnEndedAt: state.endedAt }
        : {};
  yield {
    content: [{ type: 'text' as const, text: state.text }],
    metadata: { custom: { ...turn.replyCustom(writingVoiceName), ...ending } satisfies HermesMessageCustom },
  };
}

/** An adapter that also tells the chat's host which ids a send got. */
export interface HostedChatModelAdapter {
  run(
    options: ChatModelRunOptions,
    onNamed?: (sessionId: string, storedId?: string) => void
  ): ReturnType<ChatModelAdapter['run']>;
}

/**
 * Maps Hermes chat IPC deltas into LocalRuntime cumulative text yields.
 * Credentials and tickets never enter the renderer.
 */
export function createHermesChatModelAdapter(
  getSessionId: () => string | null,
  opts?: {
    onSessionResolved?: (sessionId: string, storedId?: string) => void;
    /** A turn's chat now runs under `to`; ignored unless `from` is still the open chat. */
    onSessionMoved?: (from: string, to: string) => void;
    getToolsEnabled?: () => boolean;
    getAgentSlug?: () => string | null;
    /** The screen's send handlers, read when a send needs one; null while none is registered. */
    getSendHandlers?: () => InferenceSendHandlers | null;
    /**
     * What Hermes holds for the mounted runtime; decides whether a run appends or
     * replaces (Edit / Retry). A getter, because each runtime mount has its own.
     */
    getServerPath?: () => ServerPath | null;
  }
): HostedChatModelAdapter {
  const startRequest = (
    requestId: string,
    messages: ChatModelRunOptions['messages'],
    { plan, queued, via, writingVoiceId }: ReturnType<typeof planRun>
  ): StartRequest => {
    const sessionId = getSessionId();
    const inference = sessionId ? null : (opts?.getSendHandlers?.()?.takeNewChatInference() ?? null);
    const keptWritingVoiceId = sessionId ? null : (opts?.getSendHandlers?.()?.takeNewChatWritingVoice() ?? null);
    return {
      requestId,
      sessionId: sessionId ?? undefined,
      messages: messagesForHermes(messages),
      toolsEnabled: opts?.getToolsEnabled?.() ?? true,
      agentSlug: opts?.getAgentSlug?.() ?? undefined,
      ...(plan.kind === 'rewind' ? { rewind: plan.request } : {}),
      ...(plan.kind === 'continue' ? { continue: true } : {}),
      ...(plan.kind === 'append' && plan.retry ? { retry: true } : {}),
      ...(queued && plan.kind === 'append' ? { queued: true } : {}),
      ...(via ? { via } : {}),
      ...(inference ? { inference } : {}),
      ...(writingVoiceId && plan.kind === 'append' ? { writingVoiceId } : {}),
      ...(keptWritingVoiceId ? { keptWritingVoiceId } : {}),
    };
  };

  /** Tells the screen why a send didn't start; returns the note to show, or throws main's error. */
  const refuse = (start: StartResult): ChatModelRunResult | null => {
    if (start.errorCode === 'rewind-unsupported') opts?.getServerPath?.()?.setRewindable(false);
    const outcome = startFailureOutcome(start);
    if (outcome.effect === 'local-unreachable') opts?.getSendHandlers?.()?.onLocalUnreachable();
    if (outcome.effect === 'private-refused') opts?.getSendHandlers?.()?.onPrivateRefused();
    if (outcome.error !== null) throw new Error(outcome.error);
    return outcome.note;
  };

  return {
    async *run({ messages, abortSignal, unstable_assistantMessageId, runConfig }, onNamed) {
      const serverPath = opts?.getServerPath?.() ?? null;
      const path = messages.map(toServerEntry);
      const send = planRun(serverPath, path, runConfig);

      // However the run ends, the runtime now shows this turn and its reply, so the
      // server path follows it. If Hermes never received the turn, main treats a later
      // Retry of it as a plain send, so a failed send never strands the chat.
      const settle = (replyText: string) => {
        serverPath?.commit(path);
        if (unstable_assistantMessageId) {
          serverPath?.append({
            id: unstable_assistantMessageId,
            role: 'assistant',
            text: replyText,
            rowId: null,
          });
        }
      };

      const requestId = crypto.randomUUID();
      const turn = createTurnListener(requestId);

      let start: StartResult;
      try {
        start = await window.electronAPI.hermesChat.startChat(startRequest(requestId, messages, send));
      } catch (err) {
        turn.stopListening();
        settle('');
        throw err;
      }

      // Main keeps a failed send as a chat, so a first send has an id then too.
      if (start.sessionId) onNamed?.(start.sessionId, start.storedSessionId);

      if (!start.success) {
        turn.stopListening();
        settle('');
        if (start.sessionId) opts?.onSessionResolved?.(start.sessionId, start.storedSessionId);
        const note = refuse(start);
        if (note) yield note;
        return;
      }

      if (start.sessionId) {
        opts?.onSessionResolved?.(start.sessionId, start.storedSessionId);
        const sentIn = start.sessionId;
        turn.followSession(sentIn, (to) => opts?.onSessionMoved?.(sentIn, to));
      }

      if (start.posted) {
        turn.stopListening();
        settle('');
        // The runtime adds a reply for every run; mark it so the thread doesn't draw it.
        yield { content: [], metadata: { custom: { roomPost: true } satisfies HermesMessageCustom } };
        return;
      }

      const stopWatchingAbort = watchAbort(abortSignal, requestId, unstable_assistantMessageId, turn);
      try {
        yield* streamTurn(turn, abortSignal, start.writingVoiceName, refuse);
      } finally {
        stopWatchingAbort();
        turn.unsubscribe();
        settle(turn.state.text);
      }
    },
  };
}
