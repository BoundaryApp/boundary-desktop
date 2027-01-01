import type { IpcResult } from '../ipc/result';
import type { CatalogProviderId } from '../providerCatalog';
import type { LlmSlotHealth } from './onboarding';
import type { KeyPlacement } from './integrationKeys';
import type { LoginSaveChoice } from './loginSaves';
import type { SessionInferenceOverride } from './inference';

/**
 * ADR 0023: a titled chat with the built-in agent, a personality's one ongoing DM, any other
 * session a personality ran (branches, pre-0023 extras), or a room.
 */
export type HermesConversationKind = 'hermes' | 'dm' | 'side' | 'channel';

/** Last-opened conversation after ready — never Recent. */
export interface HermesLastOpened {
  kind: HermesConversationKind;
  /** Session id for Hermes chats, DMs and side chats; channel id for rooms. */
  id: string;
}

export interface HermesChatThreadSummary {
  id: string;
  title: string;
  updatedAt?: string;
  /** When the session started, if the source says (headers: "started …", "since …"). */
  createdAt?: string;
  /** Gateway session source (e.g. webui, boundary, cli, telegram). */
  source?: string;
  /** Which agent owns this conversation. Defaults to Assistant when omitted. */
  agentSlug?: string;
  /** Hermes chat, a personality's standing DM, a side chat, or a channel (ADR 0023). */
  kind?: HermesConversationKind;
  /** Set when kind is channel. */
  channelId?: string;
  /** Channel slug for rail / Recent meta. */
  channelSlug?: string;
  /** Set when this chat was branched from another (message-actions Phase 3). */
  branch?: HermesChatBranchInfo;
  /**
   * The project the conversation lives in, or null for No project (ADR 0024). For a DM it is
   * the folder the agent works in, not a filing.
   */
  projectId?: string | null;
  /**
   * An agent thread's scope (quiet start decision 9): null for the agent's Home thread, else the
   * project it is the thread for. Set on kind dm only. A Home thread's `projectId` is still its
   * Works in folder (spec open question 6); a project thread's is its project.
   */
  agentScope?: string | null;
  /** The session's working folder as Hermes last reported it (session.list); main only. */
  cwd?: string;
  /** Messages Hermes has stored for the session (`session.list` `message_count`); main only. */
  messageCount?: number;
  /** Hermes holds nothing for this chat: only Boundary's record of its failed sends. */
  failed?: boolean;
}

/** A send that left nothing in Hermes, kept so the message and its error aren't lost. */
export interface HermesFailedTurn {
  id: string;
  /** The user's message. Lives only in the app's local store. */
  text: string;
  noReply: HermesNoReply;
  errorCode?: HermesChatStartErrorCode;
  /** ISO time of the send; places the turn among Hermes's rows. */
  at: string;
  /** The voice chip it was sent with, so its Retry keeps the voice (ADR 0056 §6). */
  writingVoiceId?: string;
}

/** Boundary's record of a chat's failed sends, by stored session id or a local id. */
export interface HermesFailedChat {
  title: string;
  agentSlug: string;
  /** The id is Boundary's own: no Hermes session has ever had it. */
  local?: true;
  turns: HermesFailedTurn[];
}

/**
 * What connecting a key from a sign-up run did, after the approve answer was sent. `health` is
 * the slot's probe result; the key itself never appears here.
 */
export type SignupConnectOutcome =
  | { ok: true; catalogId: CatalogProviderId; displayName: string; health: LlmSlotHealth; isDefault: boolean }
  | { ok: false; catalogId: CatalogProviderId; displayName: string; error: string };

/**
 * The answer to a parked approval or credential prompt. `errorCode: 'not-pending'` means main no
 * longer holds the request (answered elsewhere, withdrawn, timed out, or its socket dropped), so
 * the card can go.
 */
export type HermesChatRespondResult = IpcResult<{
  errorCode?: 'not-pending';
  /** Set when a bound viewer capture was approved: how connecting its key went. */
  signupConnect?: SignupConnectOutcome;
}>;

export interface HermesCreateHermesChatPayload {
  /** The project the chat starts in (the rail's project); null for No project. */
  projectId?: string | null;
}

/** Where a branched chat came from; kept in Boundary's session meta. */
export interface HermesChatBranchInfo {
  /** The parent's stored session id (durable across restarts). */
  parentId: string;
  /** The parent's title when the branch was made, so the label never needs a lookup. */
  parentTitle?: string;
  /** How many leading messages were copied from the parent (they carry no times). */
  seededCount: number;
  branchedAt: string;
}

export interface HermesChatBranchPayload {
  parentSessionId: string;
  agentSlug?: string;
  /** Title of the parent chat; the branch is "<title> · branch". */
  parentTitle?: string;
  /** The visible messages up to the cut, text only (CR 0001 R2 stopgap). */
  seed: HermesChatMessage[];
}

/** Save a reply as a Markdown file; the save dialog opens in the project folder. */
export interface HermesSaveReplyPayload {
  projectId: string;
  content: string;
}

export type HermesSaveReplyResult = IpcResult<{
  path?: string;
  /** The user closed the dialog; nothing was written. */
  canceled?: boolean;
}>;

/** Show a file the agent wrote in Finder; only paths inside the project folder. */
export interface HermesRevealProjectFilePayload {
  projectId: string;
  relativePath: string;
}

export type HermesRevealProjectFileResult = IpcResult;

/** Read an HTML page an agent wrote, by its path inside the containers. */
export interface HermesHtmlPreviewPayload {
  containerPath: string;
}

export type HermesHtmlPreviewResult = IpcResult<{ html?: string; name?: string }>;

export type HermesChatBranchResult = HermesChatCreateThreadResult;

/** How a channel user line entered the room (0009). */
export type HermesChatDelivery = 'posted' | 'woke';

export interface HermesChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  /** Which agent spoke this assistant turn (channel multi-speaker). */
  agentSlug?: string;
  /** Channel user line: bulletin vs @-address. Omitted on DMs and assistant turns. */
  delivery?: HermesChatDelivery;
  /** When the message was stored, unix seconds. Omitted when the source has no time. */
  timestamp?: number;
  /** Durable Hermes transcript row id (rewind / edit target). Gateway rows only. */
  rowId?: number;
  /** Assistant turns: paths the turn's tools wrote (container paths, as Hermes saw them). */
  files?: string[];
  /** Assistant turns: how many tools ran in the whole turn. Omitted when unknown. */
  toolCount?: number;
  /**
   * Assistant turns: what the turn's tools sent past the inside, as kinds, counts and hosts
   * (boundary zones decision 7). On the turn's last reply only.
   */
  crossings?: import('../boundaryCrossings').ToolCrossing[];
  /** Assistant turns: kanban tasks the turn filed (`kanban_create`), in call order. */
  tasksFiled?: import('./hermesKanban').KanbanFiledTask[];
  /**
   * Plans the turn proposed (`propose_plan`), in call order: on its reply, or on the user turn when
   * no reply text came.
   */
  plansProposed?: import('../stepPlans').ProposedPlan[];
  /** Assistant turns cut short: how the reply ended (Boundary's note; Hermes keeps only the text). */
  ending?: HermesReplyEnding;
  /** User turns whose reply never came: why (Boundary's note; Hermes saves nothing). */
  noReply?: HermesNoReply;
  /** A failed send from Boundary's own record: Hermes has no row for it. */
  localOnly?: boolean;
  /** The writing voice the reply was written in (assistant rows), from Boundary's notes. */
  writingVoiceName?: string;
}

/**
 * How a reply was cut short (run-control spec). `stopped`: the user pressed Stop.
 * `interrupted`: the user sent a new message over it (Send now, Phase 2).
 */
export type HermesReplyEnding = 'stopped' | 'interrupted';

/**
 * Why a turn ended before any reply text. `stopped`/`interrupted` as above; `failed`: Hermes
 * or the provider reported an error; `halted`: Hermes ended the turn itself; `timeout`:
 * Boundary gave up waiting; `empty`: the turn completed with no text. `unknown` is never
 * stored: the renderer shows it for an unanswered message with no note and no turn running.
 */
export type HermesNoReplyReason =
  | 'stopped'
  | 'interrupted'
  | 'failed'
  | 'halted'
  | 'timeout'
  | 'empty'
  /** Boundary refused the send because nothing answered its health check. Live only. */
  | 'unreachable'
  /** The user stopped the send while it waited for the local model; it was never submitted. */
  | 'withdrawn'
  | 'unknown';

export interface HermesNoReply {
  reason: HermesNoReplyReason;
  /** Provider or Hermes error text, when there was one. */
  error?: string;
  /** The identity of the Circle member whose shared model couldn't serve. */
  provider?: string;
}

/** A turn Boundary is running on Hermes (any window, including detached chats). */
export interface HermesRunningTurn {
  requestId: string;
  /** Every id the renderer may hold for the chat (runtime and stored). */
  sessionIds: string[];
  agentSlug: string | null;
  /** ISO time the turn was submitted. */
  startedAt: string;
  /**
   * `held`: waiting in Boundary's line for turns (workload plan Phase 1), not yet submitted.
   * Absent or `running` otherwise.
   */
  admission?: 'held' | 'running';
  /** With `held`: where it stands in line, once the line has said. */
  held?: HermesHeldTurn;
  /** A request of this running turn waits for a slot at the model server. */
  atGate?: true;
  /** A held channel message its channel already shows, so it can't be cancelled. */
  posted?: true;
}

/** What **Cancel** on a held send gives back to the composer. */
export interface HermesCancelledSend {
  text: string;
  writingVoiceId?: string;
  /** The chat held nothing but this message, so it is gone with it. */
  newChat?: true;
  /** The message was on screen before this send (a Retry or a Continue), so it stays there. */
  resent?: true;
}

/** Replies at once for the local model server (set in Inference, workload plan Phase 1a). */
export interface RepliesAtOnce {
  /** The server's origin. */
  server: string;
  /** What turns are held to: `override`, else `reported`, else 1. */
  limit: number;
  /** The parallel count the server reports for the selected model, when it reports one. */
  reported?: number;
  /** The user's setting, when they changed it. */
  override?: number;
}

/** A turn waiting in line, as the `held` phase reports it. Ids and a model name only. */
export interface HermesHeldTurn {
  /**
   * `server`: a free slot on its local model server. `switch`: replies that a model change would
   * cut. `step`: the plan step running in its chat.
   */
  waitingFor: 'server' | 'switch' | 'step';
  /** With `switch`: the model Hermes moves to, this turn's or that of a turn ahead of it. */
  model?: string;
  /** 1 for the next turn to start. */
  position: number;
  /** Turns ahead of this one: the running ones it waits for plus those waiting before it. */
  ahead: number;
  /** Turns the server runs at once; 1 for a switch. */
  limit: number;
  /** A session id for each running turn it waits for, for the chat names the line links. */
  runningSessionIds: string[];
}

export interface HermesChatStartPayload {
  requestId?: string;
  sessionId?: string;
  messages: HermesChatMessage[];
  /** When false, disable session toolsets before prompt.submit when the gateway supports it. */
  toolsEnabled?: boolean;
  /** Route the turn to this agent’s Hermes profile when not the built-in Assistant. */
  agentSlug?: string;
  /** Edit / Retry: replace history from this user turn onward instead of appending. */
  rewind?: HermesChatRewindRequest;
  /** Retry of a failed send Hermes never held: a plain send, and a later failure replaces it. */
  retry?: boolean;
  /**
   * Continue a stopped reply: submit a hidden continue instruction instead of a user turn.
   * Hermes kept the partial, so the new reply picks up from it. Gateway DMs only.
   */
  continue?: boolean;
  /**
   * Sent from the desktop's queue after a reply completed (run-control spec 2.4). If Hermes is
   * still releasing that turn, it holds this prompt and runs it next instead of redirecting.
   * Gateway DMs only; a channel wake ignores it.
   */
  queued?: boolean;
  /** Which run control sent this (the queue, Send now); logged only. */
  via?: HermesRunControl;
  /**
   * The project for the chat when this send creates its session (an empty composer). Ignored
   * once the chat exists: its stored project applies (ADR 0024).
   */
  projectId?: string | null;
  /**
   * The chat's inference when this send creates its session (Send via OpenRouter from an
   * empty chat). Ignored once the chat exists: set it with `hermes-chat:set-session-inference`.
   */
  inference?: SessionInferenceOverride;
  /** A voice chip on this message (ADR 0056 §6): sent as this turn's context. */
  writingVoiceId?: string;
  /** A voice kept for a chat that has no session yet; stored on the session this send creates. */
  keptWritingVoiceId?: string | null;
}

/** The user turn an Edit or Retry replaces, as the renderer last saw it on the server. */
export interface HermesChatRewindRequest {
  /** 0-based index among the session's user turns. */
  userOrdinal: number;
  /** Durable row id when the renderer has it from history; preferred over the ordinal. */
  rowId?: number;
  /** The replaced turn's text, so main can confirm the target before cutting. */
  expectedText: string;
}

export type HermesChatStartErrorCode =
  | 'gateway-unreachable'
  | 'local-unreachable'
  /** Nothing the chat would use answered a health check, so nothing was restarted or sent. */
  | 'provider-unreachable'
  /** The privacy lock left the chat's chain with nothing to send to (ADR 0033 §4). */
  | 'private-refused'
  | 'apply-failed'
  | 'rewind-stale'
  | 'rewind-unsupported';

export type HermesChatStartResult = IpcResult<{
  requestId: string;
  sessionId?: string;
  /** The stored id behind `sessionId`, which is the id chat lists use. */
  storedSessionId?: string;
  errorCode?: HermesChatStartErrorCode;
  /** The chat's shared model can't serve either; `error` says so. */
  sharedUnavailable?: boolean;
  /** The identity of the Circle member whose shared model stopped the send. */
  provider?: string;
  /** Channel send with no member @ — persisted as a post, no model turn. */
  posted?: boolean;
  /** The writing voice this turn's reply is written in, for its details. */
  writingVoiceName?: string;
}>;

/**
 * Which run control started a send or cut a run short, for the turn debug log only
 * (run-control spec, Phase 2): a queue drain, Send now by ⌘↵, by the menu (Enter or a
 * click) or on a queue chip, or Stop.
 */
export type HermesRunControl =
  | 'queue-drain'
  | 'send-now-cmd-enter'
  | 'send-now-menu-enter'
  | 'send-now-menu-click'
  | 'send-now-chip'
  | 'stop';

export interface HermesChatCancelPayload {
  requestId: string;
  /** Stop the chat's running turn whatever its request id (a window reopened mid-turn). */
  sessionId?: string;
  /** Why the run is being cut short; recorded on the partial reply. Defaults to `stopped`. */
  reason?: HermesReplyEnding;
  /** Which control cut it short; logged only. */
  via?: HermesRunControl;
}

export interface HermesChatChunkEvent {
  requestId: string;
  delta: string;
  agentSlug?: string;
}

export interface HermesChatSpeakerEvent {
  requestId: string;
  sessionId?: string;
  agentSlug: string;
  /** The writing voice this speaker's reply is written in (a room member, ADR 0056 §7). */
  writingVoiceName?: string;
}

export interface HermesChatEndEvent {
  requestId: string;
  finishReason?: string;
  sessionId?: string;
  /** Set when the turn ended without any reply text. */
  noReply?: HermesNoReply;
  /** When main saw the turn finish (ms), for a reply that finished; not on a cancel. */
  endedAt?: number;
}

export interface HermesChatErrorEvent {
  requestId: string;
  error: string;
  /** Set when a send that waited in line was refused, as `HermesChatStartResult` has it. */
  errorCode?: HermesChatStartErrorCode;
  sharedUnavailable?: boolean;
  provider?: string;
}

export type HermesChatListThreadsResult = IpcResult<{
  threads: HermesChatThreadSummary[];
}>;

export type HermesChatCreateThreadResult = IpcResult<{ thread?: HermesChatThreadSummary }>;

export interface HermesOpenAgentDmPayload {
  agentSlug: string;
  /**
   * The scope whose thread to open (quiet start decision 9): a project id, or null or absent for
   * the agent's Home thread. A project thread is made the first time and works in the project.
   */
  projectId?: string | null;
}

export interface HermesOpenAgentDmResult extends HermesChatCreateThreadResult {
  /** True when no standing DM existed and one was made. */
  created?: boolean;
}

export interface HermesSetLastOpenedPayload {
  kind: HermesLastOpened['kind'];
  id: string;
}

export type HermesSetLastOpenedResult = IpcResult<{
  lastOpened?: HermesLastOpened | null;
}>;

export interface HermesChatHistoryPayload {
  sessionId: string;
}

export type HermesChatHistoryResult = IpcResult<{
  messages: HermesChatMessage[];
  /** Runtime session id after resume (may differ from the stored id). */
  sessionId?: string;
  /** Set for a branched chat, so the copied messages can be told apart. */
  branch?: HermesChatBranchInfo;
}>;

/** Live usage / phase telemetry pushed during a turn (JSON-RPC) or at finish (HTTP). */
export type HermesChatPhase =
  | 'idle'
  | 'preparing'
  | 'restarting'
  /** Waiting in Boundary for a slot on the local model server; `held` says where. */
  | 'held'
  | 'tool'
  | 'generating'
  | 'done';

/** A chat's kept writing voice changed (ADR 0056 §6); the transcript shows a line for it. */
export interface WritingVoiceMark {
  id: string;
  at: string;
  kind: 'kept' | 'cleared';
  voiceId: string | null;
  /** The voice's name when the mark was made, so the line reads the same after a delete. */
  voiceName: string | null;
}

/** A chat's kept writing voice, and the marks it left. */
export interface HermesSessionWritingVoice {
  voiceId: string | null;
  voiceName: string | null;
  marks: WritingVoiceMark[];
}

export interface HermesChatUsageSnapshot {
  contextUsed?: number | null;
  contextMax?: number | null;
  contextPercent?: number | null;
  contextEstimated?: boolean | null;
  avgTps?: number | null;
  prompt?: number | null;
  completion?: number | null;
}

export interface HermesChatPhaseEvent {
  requestId: string;
  sessionId?: string;
  phase: HermesChatPhase;
  toolName?: string;
  toolTurn?: number;
  maxTurns?: number;
  elapsedSec?: number;
  visibleTokens?: number;
  usage?: HermesChatUsageSnapshot;
  /** The chat's shared model can't serve, so it is leaving the router. */
  sharedUnavailable?: boolean;
  /** `preparing`: Hermes is parked on its recovery ladder, waiting to try the provider again. */
  recovery?: HermesRecoveryWait;
  /** `held`: the turn's place in line for its local model server. */
  held?: HermesHeldTurn;
}

/** One rung of Hermes's auto-recovery ladder (`agent/turn_recovery_autorecover.py`). */
export interface HermesRecoveryWait {
  cycle: number;
  total: number;
  /** Seconds until the next try; 0 once Hermes is trying again. */
  retryInSec: number;
  /** Who it's waiting for; absent on a chain, where the router tried them all. */
  provider?: string;
}

export interface HermesChatContextFile {
  label: string;
  path: string;
  chars: number;
  estTokens: number;
  loaded: boolean;
  status: string;
}

/**
 * Where a session's history budget cuts the transcript (CR 0002 R2). The stack decides the
 * cut; desktop only draws it. `budget: null` means the session has no budget.
 */
export interface HermesHistoryWindow {
  budget: number | null;
  /** Tokens of history sent: the verbatim tail plus any summary. */
  tokens: number | null;
  /** First transcript row the model sees verbatim. */
  firstRowId: number | null;
  /** True when rows before `firstRowId` reach the model as a compression summary. */
  summarised: boolean;
}

export interface HermesChatContextBreakdown {
  categories: Array<{ id: string; label: string; tokens: number; color?: string }>;
  contextUsed: number;
  contextMax: number;
  contextPercent: number;
  contextEstimated: boolean;
  model?: string;
  contextFiles?: HermesChatContextFile[];
  /** The next reply's history cut. Absent when the stack doesn't report one (no R2). */
  history?: HermesHistoryWindow;
}

export type HermesChatToolStatus = 'running' | 'generating' | 'done';

export interface HermesChatToolEvent {
  requestId: string;
  sessionId?: string;
  toolId: string;
  name: string;
  status: HermesChatToolStatus;
  turn?: number;
  maxTurns?: number;
  args?: Record<string, unknown>;
  /** What the tool card shows: Hermes's summary, or the result when there is none. */
  summary?: string;
  /** The tool's own answer (`result_text`), e.g. kanban_create's `{"ok": …}` JSON. */
  result?: string;
  durationSec?: number;
  paths?: string[];
}

export type HermesApprovalChoice = 'once' | 'session' | 'always' | 'deny';

/**
 * The MCP call behind an approval, sent for tools on `trust: untrusted` servers (stack v0.3.3).
 * Hermes redacts and caps the arguments before sending them.
 */
export interface HermesApprovalMcpCall {
  server: string;
  tool: string;
  arguments: Record<string, unknown> | null;
  toolCallId?: string;
}

export interface HermesChatApprovalEvent {
  rpcRequestId: string;
  sessionId: string;
  approvalRequestId: string;
  command?: string;
  description?: string;
  toolName?: string;
  choices: HermesApprovalChoice[];
  allowSession?: boolean;
  allowPermanent?: boolean;
  smartDenied?: boolean;
  replayed?: boolean;
  mcp?: HermesApprovalMcpCall;
}

export interface HermesChatApprovalRespondPayload {
  rpcRequestId: string;
  choice: HermesApprovalChoice;
  all?: boolean;
}

export interface HermesChatApprovalAckPayload {
  sessionId: string;
  approvalRequestId: string;
}

/** Hermes server requests that ask the user for a credential (masked input). */
export type HermesCredentialRequestKind =
  | 'secret'
  | 'vault.unlock_prompt'
  | 'vault.save_login'
  | 'vault.code'
  | 'vault.create_login'
  | 'vault.capture_secret';

/** Sent to the renderer. Never carries a credential value. */
export interface HermesChatCredentialRequestEvent {
  rpcRequestId: string;
  sessionId: string;
  kind: HermesCredentialRequestKind;
  /** secret: the env var the value is saved as. */
  envVar?: string;
  /** secret: why the skill needs it. */
  prompt?: string;
  /** vault.unlock_prompt: password manager id and display name. */
  backend?: string;
  displayName?: string;
  /** vault.save_login / vault.code / vault.create_login / vault.capture_secret: the site the login, code or key is for. */
  origin?: string;
  site?: string;
  /** vault.code: where to find the code. */
  hint?: string;
  /** vault.create_login: the username or email the agent is signing up with. */
  identifier?: string;
  /** vault.create_login: replace the password of a login made earlier for this site. */
  regenerate?: boolean;
  /** vault.capture_secret: the environment-variable name the key is stored under. */
  name?: string;
  /** vault.capture_secret: `env` saves it to the agent's `.env`; `viewer` hands it to the client. */
  destination?: 'env' | 'viewer';
  /** vault.capture_secret: the key's last four characters, never the key. */
  last4?: string;
  /** vault.capture_secret: `env` would overwrite a value the agent already has. */
  replaces?: boolean;
  /** vault.capture_secret, viewer: the capture is from a sign-up run and can be connected. */
  signup?: { catalogId: CatalogProviderId; displayName: string; replaces: boolean };
  /** vault.capture_secret, viewer: why it can't be connected. Absent when `signup` is set. */
  signupRefusal?: string;
  /** secret: the host of the skill's `help` when it's an https URL, to fill in **Used for**. */
  helpHost?: string;
  /** secret: Boundary already holds a key under `envVar`, bound to this host (ADR 0082 §1). */
  savedKey?: { host: string };
  /** secret: Boundary keeps the key and answers with a placeholder; false on a remote stack host. */
  keysHere?: boolean;
  replayed?: boolean;
}

/**
 * The user's answer. Omit `value`, `login`, `createLogin` and `approve` to skip.
 * `login` is only for `vault.save_login`, `createLogin` only for `vault.create_login`, `approve`
 * only for `vault.capture_secret`, and `value` for every other kind.
 */
export interface HermesChatCredentialRespondPayload {
  rpcRequestId: string;
  value?: string;
  login?: { identifier: string; password: string };
  /** Approve a password Hermes generates, or one the user typed. */
  createLogin?: { generate: true } | { password: string };
  /** vault.create_login: also save the login to Bitwarden. Stays in Boundary; Hermes never sees it. */
  bitwarden?: LoginSaveChoice;
  /** Approve storing a captured key. */
  approve?: true;
  /**
   * secret, when the event said `keysHere`: bind `value` to a host, or answer with the key
   * Boundary already holds for the variable (no `value`).
   */
  integrationKey?: { host: string; placement: KeyPlacement } | { useSaved: true };
}

/** One question of a Hermes `clarify` request. */
export interface HermesChatClarifyQuestion {
  /** Hermes's id for the question (`q0`, `q1`, …); answers are keyed by it. */
  qid: string;
  question: string;
  /** Up to four choices, best first. Empty: the question is open-ended. A typed answer is always allowed. */
  choices: string[];
  /** The choice Hermes marked recommended, without the label. */
  recommended?: string;
  /** Several choices may be picked. */
  multiSelect: boolean;
}

/** The agent asks the person one to five questions and waits for the answers. */
export interface HermesChatClarifyRequestEvent {
  rpcRequestId: string;
  sessionId: string;
  questions: HermesChatClarifyQuestion[];
  /** Answers Hermes already holds for this request, by qid (`null` = skipped), after a reconnect. */
  answered?: Record<string, string | null>;
  replayed?: boolean;
}

/**
 * The person's answers by qid: a string, the picked choices for a multi-select question, or
 * `null` to skip it. A question left out is skipped. Omit `answers` to skip every question.
 */
export interface HermesChatClarifyRespondPayload {
  rpcRequestId: string;
  answers?: Record<string, string | string[] | null>;
}

export interface HermesChatTurnStats {
  requestId: string;
  sessionId?: string;
  prompt?: number | null;
  generated?: number | null;
  visible?: number | null;
  ttftSec?: number | null;
  avgTps?: number | null;
}

export type HermesChatBreakdownResult = IpcResult<{
  breakdown?: HermesChatContextBreakdown;
}>;

/** A chat's id, or null for a chat with no session yet. */
export interface HermesChatToolsPayload {
  sessionId: string | null;
}

/** The tool names Hermes offers a chat, as it registers them (`tools.show`). */
export type HermesChatToolsResult = IpcResult<{ tools: string[] }>;

export interface HermesCompletePathPayload {
  word?: string;
  cwd?: string;
  sessionId?: string;
}

/**
 * One `complete.path` item as Hermes sends it. For an `@` word, `text` is the whole reference,
 * `@` included (`@file:letters/acme.md`, `@folder:docs/`, `@diff`, `@<profile>`).
 */
export interface HermesCompletePathItem {
  text: string;
  display?: string;
  meta?: string;
}

export type HermesCompletePathResult = IpcResult<{
  items: HermesCompletePathItem[];
}>;

