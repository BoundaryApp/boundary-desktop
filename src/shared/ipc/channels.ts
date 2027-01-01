/**
 * Every IPC channel between main and the renderer, with its arguments and result.
 *
 * Main registers each invoke channel with `handle` or, when the result is an IpcResult,
 * `handleResult` (src/main/ipc.ts); both check the handler against this map. Preload exposes
 * each channel with `invoker` and subscribes to events with `listen` (src/preload.ts), so
 * `window.electronAPI` takes its types from here.
 */
import type { UpdatableAddonId } from '../types/addonUpdates';
import type { EngineNotice } from '../types/engineNotice';
import type {
  AnswerPlanHoldPayload,
  ChangePlanStepPayload,
  OpenStepPlanPayload,
  PlanRunChangedEvent,
  RunStepPlanPayload,
  StepPlanResult,
  StopPlanRunPayload,
  SummariseChatPayload,
  SummariseChatResult,
} from '../stepPlans';
import type { ChatCrossingsResult } from '../chatCrossingLedger';
import type { LoginSaveNote, LoginSaveOptions } from '../types/loginSaves';
import type { SkillWriteOutcome, SkillWriteResolvePayload, StagedSkillWrite } from '../skillWrites';
import type {
  CirclesEventChannels,
  CirclesInvokeChannels,
  RingAction,
  RingAlert,
} from '@boundary/circles/shared';
import type { SshStackHostLocation, StackHostLocation } from '../types/stackHostLocation';
import type {
  SshLocationDraft,
  StackInstallJobState,
  StackInstallStartResult,
  StackLinkKeyResult,
  StackLocationCheck,
  StackLocationState,
  StackLocationSwitchResult,
  StackOwnModel,
} from '../types/stackLocation';
import type { InferenceStack } from '../types/inferenceChain';
import type { RunProgressView } from '../types/runs';
import type { DesktopAgentSpot } from '../types/desktopAgent';
import type { AppCommand } from '../appCommands';
import type { StackHostCapabilities } from '../stackCapabilities';
import type { GiveBackView } from '../engineGiveBack';
import type { PoolSettings, TrustLevel } from '../types/confidential';
import type { AddProviderResult, ConfidentialSpend, ConfidentialState, PoolRanking } from '../types/confidentialState';
import type {
  DetectorCheckResult,
  DetectorProvider,
  DetectorStatus,
  WritingCheckFilePayload,
  WritingCheckFileResult,
  WritingCheckPickPayload,
} from '../types/writingCheck';
import type { ReportContext } from '../bugReport';
import type { WhatsNewSnapshot } from '../types/whatsNew';
import type { SignupProfile, StartSignupRunResult } from '../types/providerSignup';
import type { SignupRunRecord } from '../providerSignupRuns';
import type { ChatHistoryImportChoices, ChatHistoryStart, ChatHistoryState, ChatHistoryStatus } from '../types/chatHistory';
import type { ThemePreference } from '../theme';
import type { CrashReportsView } from '../crashReports';
import type { MediaAccess, MediaAccessStatus, MediaDevice } from '../types/media';
import type { IpcResult } from './result';
import type {
  ActualAccess,
  ActualBudgetsResult,
  ActualConnectInput,
  AddonInstallOptions,
  AliasAccount,
  AliasAction,
  AliasConnectInput,
  AliasConnectResult,
  EmailAlias,
  ActualConnectResult,
  ActualOverview,
  AddonScriptResult,
  ActualServerInput,
  ActualSignInMethod,
  EmailAccountInput,
  EmailMailboxesResult,
  EmailOverview,
  EmailSettingsInput,
  AddonId,
  BitwardenConnectInput,
  BitwardenConnectResult,
  BitwardenOverview,
  BitwardenSyncResult,
  AddonInstallSnapshot,
  AddonListing,
  TwentyAccess,
  TwentyConnectInput,
  TwentyConnectResult,
  TwentyReadKeyResult,
  TwentyWorkspace,
  VikunjaConnectInput,
  VikunjaConnectResult,
  VikunjaStoreView,
} from '../types/addons';
import type {
  RunningWorkItem,
  UpdateChannel,
  UpdateRestartResult,
  UpdateSnapshot,
} from '../types/updates';
import type {
  AssistantStackLifecycleSnapshot,
  LocalStackUpgradeResult,
  AssistantStackStatus,
  EnsureAssistantStackResult,
} from '../types/assistantStack';
import type {
  CalendarAccessPayload,
  CalendarActionResult,
  CalendarConnectPayload,
  CalendarListResult,
  CalendarPrepareResult,
  CalendarProgressEvent,
  CalendarReplacePasswordPayload,
  CalendarSlugPayload,
  CalendarTestPayload,
  CalendarTestResult,
  MacCalendarsPayload,
  MacConnectPayload,
  MacStatusResult,
} from '../types/calendars';
import type {
  AcknowledgeCapabilityResult,
  CapabilityAssessment,
  CapabilityStatus,
  RuntimeProvisionSnapshot,
} from '../types/capability';
import type {
  CodingAccessRequestEvent,
  CodingAgentBusy,
  CodingCreateFolderPayload,
  CodingCreateFolderResult,
  CodingDeleteFolderPayload,
  CodingDeleteFolderResult,
  CodingDeleteInspect,
  CodingFolderInspect,
  CodingFoldersResult,
  CodingGrantPayload,
  CodingNewFolderCheck,
  CodingNewFolderDefaults,
  CodingProjectFolderPayload,
  CodingRemoveFolderPayload,
  CodingRevokePayload,
} from '../types/codingFolders';
import type { CodingProgressEvent } from '../types/codingProgress';
import type { ProjectCreateProgressEvent, ProjectCreateRunning } from '../types/projectCreate';
import type { ComposeInventorySnapshot } from '../types/composeInventory';
import type {
  HermesSessionWritingVoice,
  HermesChatApprovalAckPayload,
  HermesChatApprovalEvent,
  HermesChatApprovalRespondPayload,
  HermesChatBranchPayload,
  HermesChatBranchResult,
  HermesChatBreakdownResult,
  HermesChatToolsPayload,
  HermesChatToolsResult,
  HermesCancelledSend,
  HermesChatCancelPayload,
  HermesChatChunkEvent,
  HermesChatClarifyRequestEvent,
  HermesChatClarifyRespondPayload,
  HermesChatCreateThreadResult,
  HermesChatCredentialRequestEvent,
  HermesChatCredentialRespondPayload,
  HermesChatRespondResult,
  HermesChatEndEvent,
  HermesChatErrorEvent,
  HermesChatHistoryPayload,
  HermesChatHistoryResult,
  HermesChatListThreadsResult,
  HermesChatPhaseEvent,
  HermesChatSpeakerEvent,
  HermesChatStartPayload,
  HermesChatStartResult,
  HermesChatToolEvent,
  HermesChatTurnStats,
  HermesCompletePathPayload,
  HermesCompletePathResult,
  HermesCreateHermesChatPayload,
  HermesOpenAgentDmPayload,
  HermesOpenAgentDmResult,
  HermesHtmlPreviewPayload,
  HermesHtmlPreviewResult,
  HermesRevealProjectFilePayload,
  HermesRevealProjectFileResult,
  HermesRunningTurn,
  RepliesAtOnce,
  HermesSaveReplyPayload,
  HermesSaveReplyResult,
  HermesSetLastOpenedPayload,
  HermesSetLastOpenedResult,
} from '../types/hermesChat';
import type {
  HermesAgentCreatePayload,
  HermesAgentDeletePayload,
  HermesAgentDeleteResult,
  HermesAgentCreateResult,
  HermesAgentSoulPayload,
  AgentProfile,
  HermesAgentSoulResult,
  HermesAgentSoulTextResult,
  HermesAgentSaveSoulPayload,
  HermesProjectAgentAddPayload,
  HermesProjectAgentPayload,
  HermesProjectAgentResult,
  HermesAgentSaveSoulResult,
  HermesAgentsListResult,
  HermesAgentUpdatePayload,
  HermesAgentUpdateResult,
} from '../types/hermesAgentTypes';
import type {
  HermesChannelAddMemberPayload,
  HermesChannelAddMemberResult,
  HermesChannelCreatePayload,
  HermesChannelCreateResult,
  HermesChannelDeletePayload,
  HermesChannelDeleteResult,
  HermesChannelRenamePayload,
  HermesChannelRenameResult,
  HermesChannelsListResult,
  HermesMakeChannelFromChatPayload,
  HermesMakeChannelFromChatResult,
  HermesMentionsListResult,
} from '../types/hermesChannelTypes';
import type {
  HermesMoveToProjectPayload,
  HermesMoveToProjectResult,
  HermesProjectChangeFolderPayload,
  HermesProjectRemoveInspect,
  HermesProjectRemovePayload,
  HermesProjectRemoveResult,
  HermesProjectCreateEmptyPayload,
  HermesProjectCreateHostPayload,
  HermesProjectPatchPayload,
  HermesProjectResult,
  HermesProjectSelectPayload,
  HermesProjectSourcesAddPayload,
  HermesProjectSourcesInspectPayload,
  HermesProjectSourcesRemovePayload,
  HermesProjectSourcesResult,
  HermesProjectSourcesRevealPayload,
  HermesProjectFileOpenPayload,
  HermesProjectFileReadPayload,
  HermesProjectFileSearchPayload,
  HermesProjectFileSearchResult,
  HermesProjectFileReadResult,
  HermesProjectFolderPayload,
  HermesProjectFolderResult,
  HermesProjectsListResult,
  HermesUndoProjectMovePayload,
  SessionProjectMark,
} from '../types/hermesProjectTypes';
import type {
  HermesSessionInferencePayload,
  HermesSessionInferenceResult,
  HermesSessionInferenceSetPayload,
} from '../types/inference';
import type {
  KanbanBoardViewResult,
  KanbanSnapshot,
  KanbanTaskAction,
  KanbanTaskActionResult,
  KanbanTaskDetailResult,
  KanbanTaskLogResult,
} from '../types/hermesKanban';
import type {
  VaultActionResult,
  VaultAddLoginPayload,
  VaultListResult,
  VaultLockPayload,
  VaultRemovePayload,
  VaultReplacePasswordPayload,
  VaultSourcesResult,
  VaultUnlockPayload,
} from '../types/hermesVault';
import type {
  BoundaryBrowserState,
  BoundaryBrowserUpdateResult,
  HostBridgeApprovalEvent,
  HostBridgeApprovalRespondPayload,
  HostBridgeBrowserSettings,
  HostAccessLevel,
  HostAccessView,
  HostBridgeGrant,
  HostChangesListing,
  HostToolsState,
  UndoResult,
} from '../types/hostBridge';
import type { WebSearchMode, WebSearchModeState } from '../webSearchMode';
import type { HostResourceSnapshot } from '../types/hostResources';
import type {
  AdoptLocalLlmInput,
  AdoptLocalLlmResult,
  CancelOAuthPkceResult,
  ClearLlmSlotInput,
  ClearOpenAiConfigResult,
  DiscoverLocalLlmsResult,
  InferenceProvidersStatus,
  ListConfiguredEndpointModelsInput,
  ListEndpointModelsInput,
  ListEndpointModelsResult,
  ListOAuthProvidersResult,
  LocalLlmChangedPayload,
  ProbeSlotHealthInput,
  ProbeSlotHealthResult,
  SaveLlmConnectionInput,
  SaveLlmConnectionResult,
  SendLlmTestMessageInput,
  SendLlmTestMessageResult,
  SetAppDefaultInput,
  AppSwitchEvent,
  InferenceStatusResult,
  SetAppDefaultResult,
  SetAppFallbacksInput,
  SetAppSharedModelInput,
  SetAppSharedModelResult,
  SetAppFallbacksResult,
  StartOAuthPkceInput,
  StartOAuthPkceResult,
  UpdateLlmModelInput,
  UpdateLlmModelResult,
} from '../types/onboarding';
import type {
  ApplyFirstRunFoldersResult,
  FirstRunFolder,
  OptionalSetupOutcome,
  PickFirstRunFoldersResult,
  SaveFirstRunFoldersResult,
  SetupProgress,
} from '../types/setupProgress';
import type { AppBadge } from '../appBadge';
import type { IntegrationKeySummary } from '../types/integrationKeys';
import type {
  WritingVoiceCheckSummary,
  WritingVoiceCreatePayload,
  WritingVoiceCreateResult,
  WritingVoiceListResult,
  WritingVoicePickResult,
  AgentWritingVoices,
  WritingVoiceActionResult,
  WritingVoiceProgress,
  WritingVoiceSamplesResult,
  WritingVoiceSource,
  WritingVoiceUsersResult,
  WritingVoiceViewResult,
} from '../types/writingVoices';

/**
 * Renderer-to-main invoke channels: the arguments the renderer sends and what the main
 * handler resolves to. An interface, so private experiments can add channels by merging.
 */
export interface IpcInvokeChannels extends CirclesInvokeChannels {
  'confidential:get-state': () => ConfidentialState;
  /** The last 30 days of pool turns per provider; null while the pool is off. */
  'confidential:get-spend': () => ConfidentialSpend | null;
  /** Rejects when the service throws; a failed check comes back in the result, not as a rejection. */
  'confidential:add-provider': (args: { id: string; apiKey: string }) => AddProviderResult;
  'confidential:remove-provider': (args: { id: string }) => ConfidentialState;
  'confidential:set-settings': (args: PoolSettings) => ConfidentialState;
  'confidential:rank': (args: { modelId: string; privateProject: boolean; projectFloor?: TrustLevel }) => PoolRanking | null;
  'confidential:refresh': () => ConfidentialState;
  /** Runs an added provider's tool test again and keeps the result. */
  'confidential:retest-tools': (args: { id: string }) => ConfidentialState;
  'addons:list': () => AddonListing[];
  /** `access` is the local workspace's setting, written before the restart step. */
  'addons:install': (id: AddonId, options?: AddonInstallOptions) => IpcResult;
  'addons:undo': (id: AddonId) => IpcResult;
  /** Stops the running install or removal; the snapshot says when it has. */
  'addons:cancel': (id: AddonId) => IpcResult;
  'addons:restart': (id: AddonId) => IpcResult;
  'addons:start': (id: AddonId) => IpcResult;
  'addons:turn-off': (id: AddonId) => IpcResult;
  /**
   * Updates the add-on to the version on offer, which main looks up. `retry` takes the version that
   * failed here last instead.
   */
  'addons:update': (id: UpdatableAddonId, options?: { retry?: string }) => IpcResult;
  'addons:remove': (id: AddonId, opts: { deleteImages: boolean }) => IpcResult;
  'addons:pending': () => string[];
  'addons:apply-pending': () => IpcResult;
  /** The card that offers engine memory back (ADR 0055 §4), or null. */
  'engine:give-back-view': () => GiveBackView;
  'engine:give-back-later': () => void;
  /** Restarts the engine at its smaller size. `stopWork` allows it while agent work runs. */
  'engine:give-back': (options: { stopWork: boolean }) => IpcResult;
  'addons:twenty-workspaces': () => TwentyWorkspace[];
  'addons:twenty-connect': (input: TwentyConnectInput) => IpcResult<{ result: TwentyConnectResult }>;
  'addons:twenty-disconnect': (slug: string) => IpcResult;
  /** Makes a hosted workspace's read-only key with its owner's sign-in, which isn't kept. */
  'addons:twenty-make-read-key': (slug: string, owner: { email: string; password: string }) => IpcResult<{ result: TwentyReadKeyResult }>;
  'addons:twenty-access': (slug: string, access: TwentyAccess) => IpcResult;
  /** Opens the local Twenty in the browser, signed in as its owner when it can. The link stays in main. */
  'addons:twenty-open': () => IpcResult<{ warning?: string }>;
  /** Copies the owner password to the clipboard, which clears after 60 s. The password stays in main. */
  'addons:twenty-copy-password': () => IpcResult;
  /** Actual's connected budgets from the stack's index, with the last `status` states. */
  'addons:actual-overview': () => ActualOverview;
  /** Runs `budget.sh status --json`, then answers as `actual-overview`. */
  'addons:actual-refresh': () => ActualOverview;
  /** The budgets a password or session token opens. The credential goes to the script's stdin only. */
  'addons:actual-server-budgets': (input: ActualServerInput) => IpcResult<{ result: ActualBudgetsResult }>;
  /** How a remote server signs in, read from Actual's unauthenticated `needs-bootstrap`. Sends no credential. */
  'addons:actual-sign-in-method': (server: string) => ActualSignInMethod;
  'addons:actual-connect': (input: ActualConnectInput) => IpcResult<{ result: ActualConnectResult }>;
  'addons:actual-disconnect': (slug: string) => IpcResult<{ result: AddonScriptResult }>;
  'addons:actual-access': (
    slug: string,
    access: ActualAccess
  ) => IpcResult<{ result: AddonScriptResult<{ mcp: string[] }> }>;
  /** Opens a budget's server in the browser, or this Mac's server when `slug` is null. */
  'addons:actual-open': (slug: string | null) => IpcResult;
  /** Copies this Mac's server password to the clipboard, which clears after 60 s. It stays in main. */
  'addons:actual-copy-password': () => IpcResult;
  /**
   * Opens Todo lists in the browser. With no slug or `main`: the signed-in web app at the `web.url`
   * `addon.sh list --json` reports, while it's on. A remote list store: its stored address, http or
   * https only.
   */
  'addons:vikunja-open': (slug?: string | null) => IpcResult;
  /** The list stores in the add-on's store, without tokens. Empty on a stack without them. */
  'addons:vikunja-instances': () => VikunjaStoreView[];
  /** The name pattern agents see a list store under, with `{slug}` for its name: the manifest's, else `todos-{slug}`. */
  'addons:vikunja-entry-name': () => string;
  /** The tokens go to `addon.sh`'s stdin only; main keeps neither. */
  'addons:vikunja-connect': (input: VikunjaConnectInput) => IpcResult<{ result: VikunjaConnectResult }>;
  'addons:vikunja-disconnect': (slug: string) => IpcResult;
  /** The account Todo lists' web app signs in as, while it's on; null before `init` or while off. Never the password. */
  'addons:vikunja-account': () => { username: string } | null;
  /** Copies that account's password to the clipboard, which clears after 60 s. It stays in main. */
  'addons:vikunja-copy-password': () => IpcResult;
  /** The connected email alias accounts, without keys. Reads the add-on's store; no request leaves this computer. */
  'addons:alias-accounts': () => AliasAccount[];
  /** The key goes to `addon.sh`'s stdin only; main keeps no copy. The first account also turns the add-on on. */
  'addons:alias-connect': (input: AliasConnectInput) => IpcResult<{ result: AliasConnectResult }>;
  /** The account's aliases stay on the service. */
  'addons:alias-disconnect': (slug: string) => IpcResult;
  /** Asks the alias service for the aliases the stack made on an account. */
  'addons:alias-list': (slug: string) => IpcResult<{ aliases: EmailAlias[] }>;
  /** Turns one alias on or off, or deletes it on the service. */
  'addons:alias-change': (slug: string, id: string, action: AliasAction) => IpcResult;
  /** Copies LightRAG's WebUI password (user `admin`) to the clipboard, which clears after 60 s. It stays in main. */
  'addons:lightrag-copy-password': () => IpcResult;
  /** Bitwarden's accounts and requests as main last read them. */
  'addons:bitwarden-overview': () => BitwardenOverview;
  /** Runs `vault.sh status --json` and `requests --json`, then answers as `bitwarden-overview`. */
  'addons:bitwarden-refresh': () => BitwardenOverview;
  /** The API key and master password go to `addon.sh`'s stdin only; main keeps neither. */
  'addons:bitwarden-connect': (input: BitwardenConnectInput) => IpcResult<{ result: BitwardenConnectResult }>;
  'addons:bitwarden-disconnect': (slug: string) => IpcResult<{ result: AddonScriptResult<{ message: string }> }>;
  /** The master password goes to `vault.sh unlock`'s stdin only. */
  'addons:bitwarden-unlock': (slug: string, masterPassword: string) => IpcResult<{ result: AddonScriptResult }>;
  'addons:bitwarden-lock': (slug: string) => IpcResult<{ result: AddonScriptResult }>;
  /** `vault.sh sync --json`, then the requests again. */
  'addons:bitwarden-sync': () => IpcResult<{ result: BitwardenSyncResult }>;
  /** Email's accounts and indexer state as main last read them. */
  'addons:email-overview': () => EmailOverview;
  /** Re-reads `addon.sh list` and the indexer log, then answers as `email-overview`. */
  'addons:email-refresh': () => EmailOverview;
  /** The password goes to `addon.sh configure`'s stdin only; main keeps none. */
  'addons:email-save-account': (input: EmailAccountInput) => IpcResult<{ result: AddonScriptResult }>;
  'addons:email-mailboxes': (slug: string) => IpcResult<{ result: EmailMailboxesResult }>;
  'addons:email-set-mailboxes': (
    slug: string,
    mailboxes: string[]
  ) => IpcResult<{ result: AddonScriptResult }>;
  /** Cancel after a refused login: removes the account only if no mailboxes were ever saved. */
  'addons:email-cancel-account': (slug: string) => IpcResult;
  'addons:email-remove-account': (slug: string) => IpcResult<{ result: AddonScriptResult }>;
  'addons:email-settings': (input: EmailSettingsInput) => IpcResult<{ result: AddonScriptResult }>;
  'addons:running-work': () => RunningWorkItem[];
  /** The installer's current snapshot, so a reopened page shows a run in progress. */
  'addons:snapshot': () => AddonInstallSnapshot | null;
  /** Every listed durable run's progress view, newest first (ADR 0085 §3). */
  'runs:list': () => RunProgressView[];
  /** Stop, where main still allows it (ADR 0046 §6). A waiting run is given up and shows cancelled. */
  'runs:stop': (runId: string) => IpcResult;
  /** Try again: re-enters a failed run at its failed step. */
  'runs:retry': (runId: string) => IpcResult;
  /** Give up a waiting or failed run. */
  'runs:give-up': (runId: string) => IpcResult;
  /** The unread count on the app's icon; main ignores a malformed badge. */
  'app-badge:set': (badge: AppBadge) => void;
  /** **Keep the agent button on the desktop** (ADR 0058 §17): whether this platform has it, and its position. */
  'desktop-agent:get': () => { available: boolean; on: boolean; hidden: boolean; shortcut: string | null };
  'desktop-agent:set': (on: boolean) => IpcResult;
  /** **Hide button** (true), or **Show the agent button** (false). */
  'desktop-agent:set-hidden': (hidden: boolean) => IpcResult;
  /** The button follows a drag; the point is the button's centre in screen coordinates. */
  'desktop-agent:drag': (center: { x: number; y: number }) => void;
  /** The button snaps to the nearest edge and remembers it; null for a malformed point. */
  'desktop-agent:drop': (center: { x: number; y: number }) => DesktopAgentSpot | null;
  /** The button's menu: the four corners and **Hide button**, as a system menu (ADR 0058 §5). */
  'desktop-agent:context-menu': () => void;
  /** Bring Boundary's window forward, for the panel's ⤢. */
  'desktop-agent:show-window': () => void;
  /** The shortcut that toggles the panel from any app, or null for none (ADR 0058 §11). */
  'desktop-agent:set-shortcut': (accelerator: string | null) => IpcResult;
  /** Whether Boundary's window is showing now; `app-window:shown` carries the changes. */
  'app-window:is-shown': () => boolean;
  'appearance:get-theme': () => ThemePreference;
  'appearance:set-theme': (preference: ThemePreference) => IpcResult;
  'crash-reports:get': () => CrashReportsView;
  'crash-reports:set': (on: boolean) => IpcResult;
  /** Quits and opens the app again, so a changed crash reports switch takes effect. */
  'crash-reports:restart': () => IpcResult;
  /** The OS's camera and microphone access for the app; no prompt. */
  'media:get-access': () => MediaAccess;
  /** Shows the macOS prompt for one device if it hasn't been answered, then reports its status. */
  'media:request-access': (device: MediaDevice) => MediaAccessStatus;
  /** Opens the system's camera or microphone privacy settings (macOS and Windows); rejects when they can't be opened. */
  'media:open-privacy-settings': (device: MediaDevice) => void;
  /** Whether this window is in a call, so quitting can ask first. */
  'calls:live': (live: boolean) => void;
  /** The calls ringing for this user, sent whenever they change, so main can alert outside the window. */
  'calls:rings': (rings: RingAlert[]) => void;
  /** What the ring sound is doing (the audio context's state, `unavailable` or `error`), for the debug log. */
  'calls:ring-sound-state': (state: string) => void;
  'urls:open-url': (url: string) => IpcResult;
  /** App details and redacted recent errors for a bug report; reads no session content. */
  'bug-report:collect': () => ReportContext;
  /** Save the report where the user picks; `saved` is false when they cancel. */
  'bug-report:save': (report: { title: string; body: string }) => IpcResult<{ saved?: boolean }>;

  'onboarding:get-status': () => InferenceProvidersStatus;
  'onboarding:clear-llm-slot': (input: ClearLlmSlotInput) => ClearOpenAiConfigResult;
  'onboarding:reconnect-saved-openrouter-key': () => SaveLlmConnectionResult;
  'onboarding:forget-saved-openrouter-key': () => ClearOpenAiConfigResult;
  'onboarding:set-app-default': (input: SetAppDefaultInput) => SetAppDefaultResult;
  'onboarding:set-app-fallbacks': (input: SetAppFallbacksInput) => SetAppFallbacksResult;
  /** The app's stack as main would plan it now, for Inference. Sends nothing to any model. */
  'inference:describe-app-stack': () => InferenceStack;
  'onboarding:set-app-shared-model': (input: SetAppSharedModelInput) => SetAppSharedModelResult;
  'onboarding:get-app-switch': () => AppSwitchEvent;
  'onboarding:cancel-app-switch': () => InferenceStatusResult;
  'onboarding:probe-slot-health': (input: ProbeSlotHealthInput) => ProbeSlotHealthResult;
  'onboarding:discover-local-llms': () => DiscoverLocalLlmsResult;
  'onboarding:adopt-local-llm': (input: AdoptLocalLlmInput) => AdoptLocalLlmResult;
  'onboarding:list-oauth-providers': () => ListOAuthProvidersResult;
  'onboarding:start-oauth-pkce': (input: StartOAuthPkceInput) => StartOAuthPkceResult;
  'onboarding:cancel-oauth-pkce': () => CancelOAuthPkceResult;
  'onboarding:list-endpoint-models': (input: ListEndpointModelsInput) => ListEndpointModelsResult;
  'onboarding:list-configured-endpoint-models': (
    input?: ListConfiguredEndpointModelsInput
  ) => ListEndpointModelsResult;
  'onboarding:save-llm-connection': (input: SaveLlmConnectionInput) => SaveLlmConnectionResult;
  'onboarding:update-llm-model': (input: UpdateLlmModelInput) => UpdateLlmModelResult;
  'onboarding:send-llm-test-message': (input: SendLlmTestMessageInput) => SendLlmTestMessageResult;

  'capability:assess': () => CapabilityAssessment;
  'capability:get-status': () => CapabilityStatus;
  'capability:acknowledge': () => AcknowledgeCapabilityResult;
  'capability:get-debug-log': () => { path: string; contents: string };

  'setup:get-progress': () => SetupProgress;
  'setup:record-outcome': (payload: { stepId: string; outcome: OptionalSetupOutcome }) => SetupProgress;
  'setup:pick-folders': () => PickFirstRunFoldersResult;
  'setup:save-folders': (payload: { folders: FirstRunFolder[] }) => SaveFirstRunFoldersResult;
  'setup:apply-folders': () => ApplyFirstRunFoldersResult;

  'assistant-stack:get-status': () => AssistantStackStatus;
  'stack-host:capabilities': () => StackHostCapabilities;
  /** The model a stack on another computer names in its `.env`; null for the local stack. */
  'stack-host:own-model': () => StackOwnModel | null;
  'stack-location:get-state': () => StackLocationState;
  /** Clears a finished install's result, then checks the form's location without storing it. */
  'stack-location:check': (payload: { draft: SshLocationDraft; confirmedFingerprint?: string }) => StackLocationCheck;
  'stack-location:start-install': (payload: {
    location: SshStackHostLocation;
    kind: 'install' | 'upgrade';
    leaveOutModels: boolean;
  }) => StackInstallStartResult;
  /** **Give up**: ends a run waiting for its connection or an answer. False when there is nothing to give up. */
  'stack-location:give-up-install': () => boolean;
  /** **Try again**: retries a run waiting for an answer. False when there is nothing to retry. */
  'stack-location:retry-install': () => boolean;
  /** True when the stop was sent; only once **Stop** is offered. */
  'stack-location:stop-install': () => boolean;
  'stack-location:switch': (location: StackHostLocation) => StackLocationSwitchResult;
  /** A key file's path, or null when the picker was cancelled. */
  'stack-location:pick-key-file': () => string | null;
  /** This install's public link key and the command that lets it in on the stack's computer. */
  'stack-location:link-key': () => StackLinkKeyResult;
  'assistant-stack:get-lifecycle': () => AssistantStackLifecycleSnapshot;
  'assistant-stack:ensure-running': () => EnsureAssistantStackResult;
  'assistant-stack:ensure-running-background': () => { started: boolean };
  'assistant-stack:ensure-and-apply-llm': () => EnsureAssistantStackResult;
  'assistant-stack:get-web-search-mode': () => WebSearchModeState;
  'assistant-stack:set-web-search-mode': (mode: WebSearchMode) => IpcResult;
  /** What the agent stack's upgrade hooks left after the last pin move on this computer. */
  'assistant-stack:get-upgrade-result': () => LocalStackUpgradeResult | null;
  'assistant-stack:dismiss-upgrade-result': () => void;
  /** What this launch found about the container engine on this computer; null when nothing is wrong. */
  'assistant-stack:get-engine-notice': () => EngineNotice | null;
  /** Ends an engine update's download; the start goes on with the engine as it was. */
  'assistant-stack:skip-engine-upgrade': () => void;
  /** While reconnecting to a stack on another computer, tries at once. */
  'assistant-stack:reconnect-now': () => void;
  /** Does a needs-you entry Boundary can do (`twenty-crm-init`); `result` is what's kept after it. */
  'assistant-stack:resolve-upgrade-need': (id: string) => IpcResult<{ result?: LocalStackUpgradeResult | null }>;

  /** Opens a chat for the agent to sign up to a catalog provider; `catalogId` is checked in main. */
  'provider-signup:start': (payload: { catalogId: string; profile: SignupProfile }) => StartSignupRunResult;
  /** The newest sign-up run per provider, without run ids. */
  'provider-signup:runs': () => SignupRunRecord[];
  /** The card's first message went out in the chat: the run's recipe no longer needs sending. */
  'provider-signup:sent': (payload: { threadId: string }) => void;
  /** Send it: the recipe again for the open, unsent sign-up of a provider. */
  'provider-signup:resend': (payload: { catalogId: string }) => StartSignupRunResult;

  'whats-new:get-state': () => WhatsNewSnapshot | null;
  'whats-new:mark-seen': (version: string) => void;
  'whats-new:set-popups': (on: boolean) => void;

  'updates:get-state': () => UpdateSnapshot;
  'updates:check': () => UpdateSnapshot;
  'updates:download': () => UpdateSnapshot;
  'updates:restart': (options: { force: boolean }) => UpdateRestartResult;
  'updates:restart-when-finished': (items: RunningWorkItem[]) => void;
  'updates:cancel-waiting': () => void;
  'updates:close-card': () => void;
  'updates:close-updated': () => void;
  'updates:skip-version': () => void;
  'updates:set-channel': (channel: UpdateChannel) => UpdateSnapshot;
  'updates:set-checks-enabled': (enabled: boolean) => UpdateSnapshot;
  'updates:set-feed-key': (key: string) => UpdateSnapshot;
  'updates:move-to-applications': () => void;

  'resources:get-snapshot': () => HostResourceSnapshot;
  'resources:subscribe-compose-inventory': () => IpcResult;
  'resources:unsubscribe-compose-inventory': () => IpcResult;

  'host-bridge:approval-respond': (
    payload: HostBridgeApprovalRespondPayload
  ) => IpcResult;
  'host-bridge:approvals-pending': () => HostBridgeApprovalEvent[];
  'host-bridge:tools-state': () => HostToolsState;
  'host-bridge:report-screen': (screen: { view: string; sheet: string | null }) => void;
  'host-bridge:browser-state': () => BoundaryBrowserState;
  'host-bridge:browser-update': (settings: HostBridgeBrowserSettings) => BoundaryBrowserUpdateResult;
  'host-bridge:browser-open': () => IpcResult;
  'host-bridge:grants-list': () => HostBridgeGrant[];
  'host-bridge:grant-revoke': (grant: { capability: string; resource: string }) => HostBridgeGrant[];
  'host-bridge:grants-revoke-all': () => HostBridgeGrant[];
  /** Stop agent: no argument reads the state; `true` stops the host bridge, `false` restarts it. */
  'host-bridge:agent-stopped': (stopped?: boolean) => { stopped: boolean; error?: string; hermesError?: string };
  /** Replace both host bridge tokens, restart the bridge with them and re-provision Hermes. */
  'host-bridge:rotate-tokens': () => IpcResult;
  'host-bridge:host-access': () => HostAccessView;
  'host-bridge:host-access-set': (level: HostAccessLevel) => HostAccessView;
  /** macOS: opens System Settings at Privacy & Security → Full Disk Access (host access phase 4). */
  'host-bridge:open-full-disk-access': () => void;
  'host-bridge:changes-list': (sessionId?: string) => HostChangesListing;
  'host-bridge:changes-undo-turn': (sessionId: string, turnKey: string, force?: string[]) => UndoResult;
  'host-bridge:changes-undo-entry': (id: string, force?: string[]) => UndoResult;
  /** Integration keys Boundary holds (ADR 0082 §6). Never the key or its placeholder. */
  'integration-keys:list': () => IntegrationKeySummary[];
  /** Remove a key: its placeholder stops working and every profile's `.env` loses the variable. */
  'integration-keys:remove': (name: string) => { removed: boolean };

  'calendars:list': () => CalendarListResult;
  'calendars:prepare': () => CalendarPrepareResult;
  /** Carries a password: never log it. */
  'calendars:test': (payload: CalendarTestPayload) => CalendarTestResult;
  /** Carries a password: never log it. */
  'calendars:connect': (payload: CalendarConnectPayload) => CalendarActionResult;
  'calendars:set-access': (payload: CalendarAccessPayload) => CalendarActionResult;
  'calendars:recheck': (payload: CalendarSlugPayload) => CalendarActionResult;
  'calendars:recheck-all': () => CalendarListResult;
  /** Carries a password: never log it. */
  'calendars:replace-password': (payload: CalendarReplacePasswordPayload) => CalendarActionResult;
  'calendars:remove': (payload: CalendarSlugPayload) => CalendarActionResult;
  'calendars:mac-status': () => MacStatusResult;
  /** macOS asks the person, so this resolves when they answer. */
  'calendars:mac-request-access': () => MacStatusResult;
  /** Restarts the calendar helper after it stopped. Takes no arguments. */
  'calendars:mac-restart-helper': () => MacStatusResult;
  'calendars:mac-connect': (payload: MacConnectPayload) => CalendarActionResult;
  'calendars:mac-set-calendars': (payload: MacCalendarsPayload) => CalendarActionResult;
  /** Opens System Settings at Privacy → Calendars. Takes no arguments. */
  'calendars:open-privacy-settings': () => CalendarPrepareResult;

  'hermes-vault:list': (payload: { agentSlug: string }) => VaultListResult;
  'hermes-vault:sources': (payload: { agentSlug: string }) => VaultSourcesResult;
  /** Carries a password: never log it. */
  'hermes-vault:add-login': (payload: VaultAddLoginPayload) => VaultActionResult;
  /** Carries a password: never log it. */
  'hermes-vault:replace-password': (payload: VaultReplacePasswordPayload) => VaultActionResult;
  'hermes-vault:remove': (payload: VaultRemovePayload) => VaultActionResult;
  /** Carries a master password: never log it. */
  'hermes-vault:unlock': (payload: VaultUnlockPayload) => VaultActionResult;
  'hermes-vault:lock': (payload: VaultLockPayload) => VaultActionResult;

  'hermes-chat:list-threads': () => HermesChatListThreadsResult;
  'hermes-chat:create-hermes-chat': (
    payload?: HermesCreateHermesChatPayload
  ) => HermesChatCreateThreadResult;
  'hermes-chat:move-to-project': (payload: HermesMoveToProjectPayload) => HermesMoveToProjectResult;
  'hermes-chat:undo-project-move': (
    payload: HermesUndoProjectMovePayload
  ) => HermesMoveToProjectResult;
  'hermes-chat:project-marks': (payload: { sessionId: string }) => SessionProjectMark[];
  'hermes-chat:list-mentions': () => HermesMentionsListResult;
  'hermes-chat:mark-mentions-seen': () => IpcResult;
  'hermes-chat:running-list': () => HermesRunningTurn[];
  'hermes-chat:open-agent-dm': (payload: HermesOpenAgentDmPayload) => HermesOpenAgentDmResult;
  'hermes-chat:branch': (payload: HermesChatBranchPayload) => HermesChatBranchResult;
  'hermes-chat:delete-failed-chat': (payload: HermesChatHistoryPayload) => IpcResult;
  'hermes-chat:save-reply': (payload: HermesSaveReplyPayload) => HermesSaveReplyResult;
  'hermes-chat:reveal-project-file': (
    payload: HermesRevealProjectFilePayload
  ) => HermesRevealProjectFileResult;
  'hermes-chat:read-html-preview': (payload: HermesHtmlPreviewPayload) => HermesHtmlPreviewResult;
  'hermes-chat:get-history': (payload: HermesChatHistoryPayload) => HermesChatHistoryResult;
  'hermes-chat:get-session-inference': (
    payload: HermesSessionInferencePayload
  ) => HermesSessionInferenceResult;
  'hermes-chat:get-crossings': (payload: HermesSessionInferencePayload) => ChatCrossingsResult;
  'step-plans:is-on': () => boolean;
  'step-plans:open': (payload: OpenStepPlanPayload) => StepPlanResult;
  'step-plans:change-step': (payload: ChangePlanStepPayload) => StepPlanResult;
  /** Writes the summary of the chat a run starts from; a second call for the plan cancels the first. */
  'step-plans:summarise': (payload: SummariseChatPayload) => SummariseChatResult;
  'step-plans:cancel-summary': (payload: SummariseChatPayload) => void;
  'step-plans:run': (payload: RunStepPlanPayload) => StepPlanResult;
  'step-plans:answer': (payload: AnswerPlanHoldPayload) => StepPlanResult;
  'step-plans:stop': (payload: StopPlanRunPayload) => StepPlanResult;
  'hermes-chat:set-session-inference': (
    payload: HermesSessionInferenceSetPayload
  ) => HermesSessionInferenceResult;
  'hermes-chat:clear-session-inference': (
    payload: HermesSessionInferencePayload
  ) => HermesSessionInferenceResult;
  'hermes-chat:context-breakdown': (payload: HermesChatHistoryPayload) => HermesChatBreakdownResult;
  /** The tools Hermes offers a chat, for the composer's zone line (boundary zones spec decision 4). */
  'hermes-chat:list-tools': (payload: HermesChatToolsPayload) => HermesChatToolsResult;
  'hermes-chat:start': (payload: HermesChatStartPayload) => HermesChatStartResult;
  'hermes-chat:cancel': (payload: HermesChatCancelPayload) => IpcResult;
  /** **Run now** on a turn held for its local model server. */
  'hermes-chat:run-now': (payload: { requestId: string }) => IpcResult;
  /** **Cancel** on a held send. Null when it is too late: it may have reached Hermes. */
  'hermes-chat:cancel-held': (payload: { requestId: string }) => HermesCancelledSend | null;
  'workload:replies-at-once': () => RepliesAtOnce | null;
  'workload:set-replies-at-once': (payload: { value: number | null }) => RepliesAtOnce | null;
  'hermes-chat:approval-respond': (
    payload: HermesChatApprovalRespondPayload
  ) => HermesChatRespondResult;
  'hermes-chat:approval-received': (
    payload: HermesChatApprovalAckPayload
  ) => IpcResult;
  /** Carries a credential value: never log it. */
  'hermes-chat:credential-respond': (
    payload: HermesChatCredentialRespondPayload
  ) => HermesChatRespondResult;
  'hermes-chat:credential-pending': () => HermesChatCredentialRequestEvent[];
  /** What a waiting new-login card can save to; null when it shows no choice. */
  'hermes-chat:login-save-options': (rpcRequestId: string) => LoginSaveOptions | null;
  'hermes-chat:login-saves': () => LoginSaveNote[];
  /** `unlocked`: the account was unlocked for this try. */
  'hermes-chat:login-save-retry': (id: string, unlocked?: boolean) => void;
  'hermes-chat:login-save-dismiss': (id: string) => void;
  'hermes-chat:clarify-respond': (payload: HermesChatClarifyRespondPayload) => HermesChatRespondResult;
  'hermes-chat:clarify-pending': () => HermesChatClarifyRequestEvent[];
  'hermes-chat:approval-pending': (sessionId?: string) => HermesChatApprovalEvent[];
  'hermes-chat:skill-write-pending': (sessionId: string) => StagedSkillWrite[];
  'hermes-chat:skill-write-resolve': (payload: SkillWriteResolvePayload) => SkillWriteOutcome;

  'hermes-kanban:snapshot': () => KanbanSnapshot;
  'hermes-kanban:task': (taskId: string) => KanbanTaskDetailResult;
  'hermes-kanban:task-log': (taskId: string, tailBytes?: number) => KanbanTaskLogResult;
  'hermes-kanban:open-board': (taskId?: string) => void;
  'hermes-kanban:board-view': (taskId?: string) => KanbanBoardViewResult;
  'hermes-kanban:action': (taskId: string, action: KanbanTaskAction) => KanbanTaskActionResult;

  'hermes-agents:list': () => HermesAgentsListResult;
  'hermes-agents:create': (payload: HermesAgentCreatePayload) => HermesAgentCreateResult;
  'hermes-agents:update': (payload: HermesAgentUpdatePayload) => HermesAgentUpdateResult;
  'hermes-agents:delete': (payload: HermesAgentDeletePayload) => HermesAgentDeleteResult;
  'hermes-agents:soul': (payload: HermesAgentSoulPayload) => HermesAgentSoulResult;
  'hermes-agents:reveal-soul': (payload: HermesAgentSoulPayload) => IpcResult;
  'hermes-agents:soul-text': (payload: HermesAgentSoulPayload) => HermesAgentSoulTextResult;
  'hermes-agents:save-soul': (payload: HermesAgentSaveSoulPayload) => HermesAgentSaveSoulResult;
  'hermes-agents:add-to-project': (payload: HermesProjectAgentAddPayload) => HermesProjectAgentResult;
  'hermes-agents:remove-from-project': (payload: HermesProjectAgentPayload) => HermesProjectAgentResult;
  'hermes-agents:set-writing-voices': (
    slug: string,
    voices: AgentWritingVoices
  ) => IpcResult<{ agent?: AgentProfile }>;

  'hermes-channels:list': () => HermesChannelsListResult;
  'hermes-channels:create': (payload: HermesChannelCreatePayload) => HermesChannelCreateResult;
  'hermes-channels:add-member': (
    payload: HermesChannelAddMemberPayload
  ) => HermesChannelAddMemberResult;
  'hermes-channels:remove-member': (
    payload: HermesChannelAddMemberPayload
  ) => HermesChannelAddMemberResult;
  'hermes-channels:rename': (payload: HermesChannelRenamePayload) => HermesChannelRenameResult;
  'hermes-channels:delete': (payload: HermesChannelDeletePayload) => HermesChannelDeleteResult;
  'hermes-channels:make-from-chat': (
    payload: HermesMakeChannelFromChatPayload
  ) => HermesMakeChannelFromChatResult;
  'hermes-channels:set-last-opened': (payload: HermesSetLastOpenedPayload) => HermesSetLastOpenedResult;

  'hermes-projects:list': () => HermesProjectsListResult;
  'hermes-projects:pick-folder': () => IpcResult<{ hostPath?: string; canceled?: boolean }>;
  'hermes-projects:create-host': (payload: HermesProjectCreateHostPayload) => HermesProjectResult;
  /** The folder create in progress, or one that ended and wasn't dismissed (ADR 0085). */
  'hermes-projects:create-running': () => IpcResult<{ running: ProjectCreateRunning | null }>;
  /** Gives up a create that waits for the stack; `runId` is its progress key. */
  'hermes-projects:create-give-up': (payload: { runId: string }) => IpcResult;
  /** Takes an ended create off the list. */
  'hermes-projects:create-dismiss': (payload: { runId: string }) => IpcResult;
  'hermes-projects:create-empty': (payload: HermesProjectCreateEmptyPayload) => HermesProjectResult;
  'hermes-projects:select': (payload: HermesProjectSelectPayload) => HermesProjectResult;
  'hermes-projects:change-folder': (payload: HermesProjectChangeFolderPayload) => HermesProjectResult;
  /** What the Remove project sheet shows (ADR 0067). */
  'hermes-projects:remove-inspect': (payload: { projectId: string }) => HermesProjectRemoveInspect;
  'hermes-projects:remove': (payload: HermesProjectRemovePayload) => HermesProjectRemoveResult;
  'hermes-projects:patch': (payload: HermesProjectPatchPayload) => HermesProjectResult;
  'hermes-projects:reveal': (payload: { projectId: string }) => IpcResult;
  'hermes-projects:complete-path': (payload: HermesCompletePathPayload) => HermesCompletePathResult;
  /** Extra source folders on a project, read from sources.yaml without a full inspect. */
  'hermes-projects:source-count': (payload: { projectId: string }) => number | null;
  'hermes-projects:sources-inspect': (
    payload: HermesProjectSourcesInspectPayload
  ) => HermesProjectSourcesResult;
  'hermes-projects:sources-add': (payload: HermesProjectSourcesAddPayload) => HermesProjectSourcesResult;
  'hermes-projects:sources-remove': (
    payload: HermesProjectSourcesRemovePayload
  ) => HermesProjectSourcesResult;
  'hermes-projects:sources-reveal': (
    payload: HermesProjectSourcesRevealPayload
  ) => IpcResult;
  'hermes-projects:sources-refresh': (
    payload: HermesProjectSourcesInspectPayload
  ) => HermesProjectSourcesResult;
  /** One level of a project source folder for the Project tab (ADR 0078 §4). */
  'hermes-projects:folder-list': (payload: HermesProjectFolderPayload) => HermesProjectFolderResult;
  /** Opens a project file in its default app, or shows it in Finder. */
  'hermes-projects:file-open': (payload: HermesProjectFileOpenPayload) => IpcResult;
  /** Reads a project file for the Project tab's preview, within size caps. */
  'hermes-projects:file-read': (payload: HermesProjectFileReadPayload) => HermesProjectFileReadResult;
  /** Finds files by name across a project's folders, best matches first. */
  'hermes-projects:file-search': (payload: HermesProjectFileSearchPayload) => HermesProjectFileSearchResult;

  /** Moving chat history (ADR 0070): the one history action's state, and whether it can run here. */
  'chat-history:status': () => ChatHistoryStatus;
  /** Asks for a parent folder, then starts the export; progress comes as `chat-history:changed`. */
  'chat-history:export': () => ChatHistoryStart;
  /** Asks for an export folder, then shows its review as `chat-history:changed` (ADR 0070 §5). */
  'chat-history:import': () => ChatHistoryStart;
  /** Imports the reviewed folder, creating the chosen agents first; progress comes as `chat-history:changed`. */
  'chat-history:import-start': (choices: ChatHistoryImportChoices) => ChatHistoryStart;
  /** Closes the review without importing. */
  'chat-history:close-review': () => void;
  /** Imports the last import's folder again, after a failure or once a missing agent exists. */
  'chat-history:import-again': () => ChatHistoryStart;
  /** Stops the running history action. False when none was running. */
  'chat-history:cancel': () => boolean;
  /** Shows the last export's folder in the file manager. */
  'chat-history:reveal': (folder: string) => IpcResult;
  'writing-voices:list': () => WritingVoiceListResult;
  'writing-check:detector-status': () => DetectorStatus;
  'writing-check:detector-check': (payload: { text: string }) => DetectorCheckResult;
  'writing-check:detector-agree': (payload: { provider: DetectorProvider }) => IpcResult;
  'writing-check:file-read': (payload: WritingCheckFilePayload) => WritingCheckFileResult;
  'writing-check:file-pick': (payload: WritingCheckPickPayload) => WritingCheckFileResult;
  'writing-voices:check': (sources: WritingVoiceSource[]) => WritingVoiceCheckSummary;
  'writing-voices:pick': () => WritingVoicePickResult;
  'writing-voices:create': (payload: WritingVoiceCreatePayload) => WritingVoiceCreateResult;
  'writing-voices:calibrate': (id: string) => WritingVoiceActionResult;
  'writing-voices:samples': (id: string) => WritingVoiceSamplesResult;
  'writing-voices:add-samples': (id: string, sources: WritingVoiceSource[]) => WritingVoiceViewResult;
  'writing-voices:remove-sample': (id: string, name: string) => WritingVoiceViewResult;
  'writing-voices:never-does': (id: string, lines: string[]) => WritingVoiceViewResult;
  'writing-voices:rename': (id: string, name: string) => WritingVoiceViewResult;
  'writing-voices:delete': (id: string) => WritingVoiceActionResult;
  'writing-voices:users': (id: string) => WritingVoiceUsersResult;
  'writing-voices:chat-get': (
    sessionId: string
  ) => IpcResult<{ voice?: HermesSessionWritingVoice }>;
  'writing-voices:chat-set': (
    sessionId: string,
    voiceId: string | null
  ) => IpcResult<{ voice?: HermesSessionWritingVoice }>;
  'writing-voices:open-style': (id: string) => WritingVoiceActionResult;
  'writing-voices:reveal': (id: string) => WritingVoiceActionResult;

  /** Opens a task's session in the system browser, signed in to OpenCode. */
  'coding-tasks:open': (openCodeSessionId: string) => IpcResult;

  'coding-folders:list': () => CodingFoldersResult;
  'coding-folders:busy': () => CodingAgentBusy;
  'coding-folders:grant': (payload: CodingGrantPayload) => CodingFoldersResult;
  'coding-folders:project-folder': (payload: CodingProjectFolderPayload) => CodingFoldersResult;
  'coding-folders:revoke': (payload: CodingRevokePayload) => CodingFoldersResult;
  'coding-folders:create-folder': (payload: CodingCreateFolderPayload) => CodingCreateFolderResult;
  'coding-folders:restart-hermes': () => CodingFoldersResult;
  'coding-folders:retry': () => CodingFoldersResult;
  'coding-folders:pick': () => CodingFolderInspect;
  'coding-folders:verify': (payload?: { force?: boolean }) => CodingFoldersResult;
  'coding-folders:remove': (payload: CodingRemoveFolderPayload) => CodingFoldersResult;
  'coding-folders:inspect-delete': (payload: { hostPath: string }) => CodingDeleteInspect;
  'coding-folders:delete': (payload: CodingDeleteFolderPayload) => CodingDeleteFolderResult;
  'coding-folders:show-trash': () => void;
  'coding-folders:new-folder-defaults': () => CodingNewFolderDefaults;
  'coding-folders:check-new-folder': (payload: { parent: string; name: string }) => CodingNewFolderCheck;
  'coding-folders:pick-parent': (payload?: { defaultPath?: string }) => IpcResult<{ canceled?: boolean; hostPath?: string }>;
  'coding-folders:inspect-folder': (payload: { hostPath: string }) => CodingFolderInspect;
  'coding-folders:access-pending': (sessionId: string) => CodingAccessRequestEvent[];
  'coding-folders:access-settle': (payload: { id: string }) => void;
}

/**
 * Main-to-renderer event channels and the payload each one carries. Main sends them with
 * `sendEvent` or `broadcast`, which check the payload against this map.
 */
export interface IpcEventChannels extends CirclesEventChannels {
  /** **Keep the agent button on the desktop** changed. */
  'desktop-agent:changed': boolean;
  /** The desktop button was hidden or shown again. */
  'desktop-agent:hidden': boolean;
  /** Step plans were switched on or off in Settings. */
  'step-plans:on-changed': boolean;
  'step-plans:run-changed': PlanRunChangedEvent;
  /** Boundary's window was shown or hidden; the page pauses on-screen-only work while hidden (ADR 0058). */
  'app-window:shown': boolean;
  /** The stored crash reports switch changed. */
  'crash-reports:changed': void;
  /** Play the ring sound, or stop it: a call is ringing while the window isn't in front. */
  'calls:ring-sound': boolean;
  /** **Answer** or **Decline** on a ring's notification. */
  'calls:ring-action': RingAction;
  /** The confidential pool's providers or settings changed. */
  'confidential:state': ConfidentialState;
  'addons:progress': AddonInstallSnapshot;
  /** The listed durable runs' progress views changed. */
  'runs:changed': RunProgressView[];
  /** What the stack host can do changed, such as callbacks from an SSH host turning on. */
  'stack-host:capabilities-changed': StackHostCapabilities;
  /** The add-on changes waiting for an assistant restart, whenever the list changes. */
  'addons:pending-changed': string[];
  'engine:give-back-changed': GiveBackView;
  /** The signed channel file lists other add-on versions than before. */
  'addons:offers-changed': void;
  /** Bitwarden's accounts and requests, each time main reads them. */
  'addons:bitwarden-changed': BitwardenOverview;
  'addons:email-changed': EmailOverview;
  'app:menu-command': AppCommand;
  'local-llm:changed': LocalLlmChangedPayload;
  'capability:progress': string;
  /** The container runtime resolve entered a stage (setup's Preparing screen). */
  'capability:provision-stage': RuntimeProvisionSnapshot;
  'assistant-stack:lifecycle': AssistantStackLifecycleSnapshot;
  /** The stack install or upgrade on another computer changed. */
  'stack-location:job': StackInstallJobState;
  /** The stack's health check passed or stopped passing. */
  'assistant-stack:ready': boolean;
  /** A slot's health changed in main (a probe, or the local model appearing or going). */
  'onboarding:status': InferenceProvidersStatus;
  'onboarding:app-switch': AppSwitchEvent;
  'resources:compose-inventory': ComposeInventorySnapshot;
  'updates:state': UpdateSnapshot;
  'whats-new:state': WhatsNewSnapshot;
  'updates:open': void;
  'updates:restart-requested': void;
  'host-bridge:approval': HostBridgeApprovalEvent;
  'host-bridge:approval-cleared': { id: string };
  'host-bridge:tools-state': HostToolsState;
  'host-bridge:host-access-changed': HostAccessView;
  /** The change ledger gained an entry, or an Undo or expiry changed it. */
  'host-bridge:changes-changed': void;
  'calendars:changed': void;
  'calendars:progress': CalendarProgressEvent;
  'hermes-chat:running': HermesRunningTurn[];
  /** A sign-up run was reported on or connected; list the runs again. */
  'provider-signup:changed': void;
  'hermes-chat:chunk': HermesChatChunkEvent;
  'hermes-chat:end': HermesChatEndEvent;
  'hermes-chat:error': HermesChatErrorEvent;
  'hermes-chat:phase': HermesChatPhaseEvent;
  'hermes-chat:speaker': HermesChatSpeakerEvent;
  'hermes-chat:tool': HermesChatToolEvent;
  /** What a coding task started in this turn is doing, at most twice a second. */
  'hermes-chat:coding-progress': CodingProgressEvent;
  'hermes-chat:approval': HermesChatApprovalEvent;
  /** An approval left main without an answer from here (Stop, withdrawn, or its socket dropped). */
  'hermes-chat:approval-cleared': { rpcRequestId: string };
  'hermes-chat:skill-write': StagedSkillWrite;
  /** A skill write left main: answered here or elsewhere, or Hermes no longer holds it. */
  'hermes-chat:skill-write-cleared': { pendingId: string };
  'hermes-chat:credential-request': HermesChatCredentialRequestEvent;
  /** A credential request left main without an answer from here (withdrawn, or its socket dropped). */
  'hermes-chat:credential-cleared': { rpcRequestId: string };
  /** Every login save with a note to show, each time one changes. */
  'hermes-chat:login-saves-changed': LoginSaveNote[];
  'hermes-chat:clarify-request': HermesChatClarifyRequestEvent;
  /** A clarify request left main without an answer from here (withdrawn, or its socket dropped). */
  'hermes-chat:clarify-cleared': { rpcRequestId: string };
  'hermes-chat:turn-stats': HermesChatTurnStats;
  'hermes-chat:sessions-changed': void;
  /** A turn's end was noted (fallback marks, pool provider): the chat's ids, any of which it may be open under. */
  'hermes-chat:inference-noted': { sessionIds: string[] };
  'hermes-agents:changed': void;
  'hermes-kanban:snapshot': KanbanSnapshot;
  'hermes-kanban:open-task': string;
  'coding-folders:progress': string;
  'writing-voices:progress': WritingVoiceProgress;
  'chat-history:changed': ChatHistoryState;
  /** A voice was created, deleted, renamed or edited. */
  'writing-voices:changed': void;
  'hermes-projects:create-progress': ProjectCreateProgressEvent;
  'coding-folders:access-request': CodingAccessRequestEvent;
  /** A request the user answered; every view drops its card. */
  'coding-folders:access-request-cleared': { id: string };
}

export type IpcChannel = keyof IpcInvokeChannels;
export type IpcArgs<C extends IpcChannel> = Parameters<IpcInvokeChannels[C]>;
export type IpcReturn<C extends IpcChannel> = ReturnType<IpcInvokeChannels[C]>;
export type IpcEventChannel = keyof IpcEventChannels;
