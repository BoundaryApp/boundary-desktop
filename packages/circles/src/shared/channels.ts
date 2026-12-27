/**
 * Circles' IPC channels: the ones its main-process code registers or sends. The app's channel
 * map (`IpcInvokeChannels`, `IpcEventChannels`) extends these, so the preload bridge and the
 * renderer see them like any other channel.
 */
import type {
  CallCheckResult,
  CallCheckSample,
  CallLogInput,
  CallPart,
  CallRingMessage,
  CallState,
  CallTunnelStats,
  CircleChannel,
  CircleChatPresence,
  CircleChatUpdate,
  CircleCreatedInvite,
  CircleMessage,
  CircleMessageRef,
  CircleNotifyGlobal,
  CircleNotifyPrefs,
  CirclePublicAddress,
  CircleReadPosition,
  CircleRole,
  CircleSharing,
  CirclesResult,
  CirclesState,
  DirectConversation,
  DirectEvent,
  DirectMessage,
  FolderScan,
  ServiceOwnerLoginInput,
  ServiceShareInput,
  ShareFolderInput,
  ShareLevel,
  SharedFolderChange,
  SharedFolderConflict,
  SharedFolderFile,
  SharedFolderListing,
  SharedFolderOnMac,
  SharedFolderProblem,
  SharedFolderRole,
  SharedServicesView,
} from './index';

/** A result with no Circles state: `success`, and `error` when it failed. */
export type PlainResult<T extends object = object> = { success: boolean; error?: string } & T;

/** Invoke channels: the renderer calls, Circles' main code answers. */
export interface CirclesInvokeChannels {
  'circles:get-state': () => CirclesState;
  /** Starts the network process if needed; the state comes back on `circles:state` too. */
  'circles:start': () => CirclesResult;
  'circles:set-display-name': (input: { name: string }) => CirclesResult;
  'circles:create': (input: { name: string }) => CirclesResult<{ key: string }>;
  /** Resolves once an online admin has admitted this device, or with the refusal. */
  'circles:join': (input: { code: string }) => CirclesResult<{ key: string }>;
  /** Stops a waiting join, or clears a failed one. */
  'circles:cancel-join': () => CirclesResult;
  'circles:create-invite': (input: {
    key: string;
    expiresInMs?: number;
    /** Kept on this device only. */
    label?: string;
  }) => CirclesResult<{ invite: CircleCreatedInvite }>;
  /** The start of each code this device keeps for a Circle, by invite id, for telling them apart. */
  'circles:invite-hints': (input: { key: string }) => CirclesResult<{ hints: Record<string, string> }>;
  /** A whole code, when the user asks to show or copy it. */
  'circles:invite-code': (input: { key: string; inviteId: string }) => CirclesResult<{ code: string }>;
  'circles:revoke-invite': (input: { key: string; inviteId: string }) => CirclesResult;
  'circles:set-role': (input: { key: string; identity: string; role: CircleRole }) => CirclesResult;
  'circles:remove-member': (input: { key: string; identity: string }) => CirclesResult;
  'circles:leave': (input: { key: string }) => CirclesResult;
  'circles:delete': (input: { key: string }) => CirclesResult;
  /** What this user shares from their local model server, and with which Circles (ADR 0034). */
  'circles:set-sharing': (input: CircleSharing) => CirclesResult;
  /** Shows the Circles diagnostics file in Finder, for pulling it off a test machine. */
  'circles:reveal-diagnostics': () => PlainResult;
  /** What the user accepts from one provider (ADR 0034 §3); applies from the next send. */
  'circles:set-provider-settings': (input: { identity: string; private: boolean; trusted: boolean }) => CirclesResult;
  /** A Circle's chat (ADR 0042). Changes arrive on `circles:chat-event`. */
  'circles:chat-channels': (input: { key: string }) => CirclesResult<{ channels: CircleChannel[] }>;
  'circles:chat-messages': (input: {
    key: string;
    channel: string;
    before?: CircleMessageRef;
    limit?: number;
  }) => CirclesResult<{ messages: CircleMessage[]; more: boolean }>;
  /** `shared` marks text shared from a Hermes chat (ADR 0042 §9); main checks its shape. */
  'circles:chat-post': (input: {
    key: string;
    channel: string;
    text: string;
    shared?: { role: 'user' | 'assistant'; model?: string };
    /** People picked from the @ list; main keeps those whose `@name` is still in the text. */
    picked?: { identity: string; name: string }[];
    /** `@channel` was picked; main keeps it when `@channel` is still in the text. */
    mentionChannel?: boolean;
    /** The message this one answers; refused below Circle format 3. */
    reply?: CircleMessageRef;
  }) => CirclesResult<{ id: string }>;
  /** One message by reference; `message` is null when this device's view doesn't hold it. */
  'circles:chat-message': (input: { key: string; channel: string; author: string; id: string }) => CirclesResult<{ message: CircleMessage | null }>;
  'circles:chat-edit': (input: {
    key: string;
    channel: string;
    id: string;
    text: string;
    picked?: { identity: string; name: string }[];
    mentionChannel?: boolean;
  }) => CirclesResult;
  'circles:chat-delete': (input: { key: string; channel: string; author: string; id: string }) => CirclesResult;
  'circles:chat-react': (input: { key: string; channel: string; author: string; id: string; emoji: string; on: boolean }) => CirclesResult;
  /** Keeps this device's read position and tells members online (a `chat.read` signal). */
  'circles:chat-read': (input: { key: string; channel: string; position: CircleReadPosition }) => CirclesResult;
  /** Admins add, rename and remove channels; they are `chat` records (ADR 0042 §1). */
  'circles:chat-add-channel': (input: { key: string; name: string }) => CirclesResult<{ id: string }>;
  'circles:chat-rename-channel': (input: { key: string; channel: string; name: string }) => CirclesResult;
  'circles:chat-remove-channel': (input: { key: string; channel: string }) => CirclesResult;
  /** Shared folders offered in a Circle, with what this Mac has of each (ADR 0049). */
  'circles:folders-list': (input: { key: string }) => CirclesResult<{ folders: SharedFolderListing[] }>;
  /** Shared services on Twenty's page (ADR 0048 §6, §8). */
  'circles:services': () => CirclesResult<{ view: SharedServicesView }>;
  'circles:service-share': (input: ServiceShareInput) => CirclesResult;
  'circles:service-stop-sharing': (input: { circle: string; service?: string }) => CirclesResult;
  /**
   * Checks and keeps a hosted workspace owner's sign-in, then moves its grants onto member keys
   * and retries revokes that waited for it. The sign-in never comes back to the renderer.
   */
  'circles:service-owner-login': (input: ServiceOwnerLoginInput) => CirclesResult;
  'circles:service-use': (input: { circle: string; provider: string; service: string; access: ShareLevel }) => CirclesResult<{ slug: string }>;
  'circles:service-stop-using': (input: { circle: string; provider: string; service: string }) => CirclesResult;
  /** The access a used service registers with. */
  'circles:service-access': (input: { circle: string; provider: string; service: string; access: ShareLevel }) => CirclesResult;
  /** Why a folder can't be shared as it is, or null; checked before the share sheet's People step. */
  'circles:folder-check': (input: { path: string }) => { problem: SharedFolderProblem | null };
  /**
   * Where a folder added from a Circle lives by default: `~/Circles/<Circle>/<folder>`, with both
   * names made safe as folder names. With no `name`, the Circle's folder.
   */
  'circles:folder-default-root': (input: { circle: string; name?: string }) => string;
  'circles:folder-share': (input: ShareFolderInput) => CirclesResult<{ key: string; root: string }>;
  /** Add an offered folder to this Mac at `root`; `key` is the folder's. */
  'circles:folder-add': (input: { circle: string; key: string; root: string }) => CirclesResult;
  /** Stop syncing a folder here; `trash` moves its files to the Trash. */
  'circles:folder-remove': (input: { key: string; trash: boolean }) => CirclesResult;
  'circles:folder-set-role': (input: { key: string; identity: string; role: SharedFolderRole; name?: string }) => CirclesResult;
  /** File changes newest first: one file's versions with whether each is here, or every file's for Activity. */
  'circles:folder-history': (input: { key: string; path?: string }) => CirclesResult<{ history: SharedFolderChange[] }>;
  /** Write an older version back as a new change; `seq` names the version. */
  'circles:folder-restore': (input: { key: string; path: string; seq: number }) => CirclesResult;
  'circles:folder-compare': (input: { key: string; copy: string }) => CirclesResult<{ conflict: SharedFolderConflict }>;
  /** Settle a conflict copy with ordinary changes. */
  'circles:folder-resolve': (input: { key: string; copy: string; keep: 'original' | 'copy' | 'both' }) => CirclesResult;
  /** This Mac's shared folders, those from Circles it left included, for the project screen. */
  'circles:folders-on-mac': () => CirclesResult<{ folders: SharedFolderOnMac[] }>;
  /** What sharing a folder would send: file count, size, and the files that stay on this Mac. */
  'circles:folder-scan': (input: { path: string }) => FolderScan;
  /** The files in a folder this Mac has added. */
  'circles:folder-files': (input: { key: string }) => CirclesResult<{ files: SharedFolderFile[] }>;
  /** Opens this Mac's copy of a folder in Finder. */
  'circles:folder-reveal': (input: { key: string }) => CirclesResult;
  /** Tells members online that this user is typing; main sends at most one every 3 seconds. */
  'circles:chat-typing': (input: { key: string; channel: string }) => void;
  /** This user's direct conversations in a Circle, most recent first (ADR 0054). */
  'circles:dm-list': (input: { key: string }) => CirclesResult<{ conversations: DirectConversation[] }>;
  /** The newest messages with one person, or those before `before`, oldest first. */
  'circles:dm-messages': (input: { key: string; peer: string; before?: string; limit?: number }) => CirclesResult<{ messages: DirectMessage[]; more: boolean }>;
  'circles:dm-send': (input: { key: string; peer: string; text: string; reply?: CircleMessageRef }) => CirclesResult<{ id: string }>;
  'circles:dm-edit': (input: { key: string; peer: string; id: string; text: string }) => CirclesResult;
  /** `unsent` is true when the message never left this Mac. */
  'circles:dm-delete': (input: { key: string; peer: string; id: string }) => CirclesResult<{ unsent: boolean }>;
  /** Marks a conversation read on this device up to message `id`; the position never leaves this Mac. */
  'circles:dm-read': (input: { key: string; peer: string; id: string }) => CirclesResult;
  /** Tells the other person this user is typing, when they are online; at most one every 3 seconds. */
  'circles:dm-typing': (input: { key: string; peer: string }) => void;
  /** This device's notification settings for a Circle, the level they resolve to, and the Circle's people count. */
  'circles:notify-prefs': (input: { key: string }) => {
    prefs: CircleNotifyPrefs;
    resolved: 'all' | 'mentions' | 'nothing';
    people: number;
    global: CircleNotifyGlobal;
  };
  'circles:set-notify-prefs': (input: { key: string; prefs: CircleNotifyPrefs }) => void;
  'circles:set-notify-global': (input: CircleNotifyGlobal) => void;
  /** The channel on screen and whether the window has focus; null when none is. */
  'circles:viewing': (input: { circleKey: string; channel: string; focused: boolean } | null) => void;
  /** Whether this run has the call transport check on (`BOUNDARY_CALLS_CHECK=1`). */
  'circles:call-check-enabled': () => boolean;
  /** One part of a call check message to one member; false when the check is off or the part is wrong. */
  'circles:call-signal-send': (input: { key: string; to: string; part: CallPart }) => boolean;
  /** This device's address as the DHT sees it, for the check's `swarm` mode. */
  'circles:public-address': () => CirclesResult<{ address: CirclePublicAddress | null }>;
  /**
   * The call service's signals: a state to the whole Circle or, with `to`, to one member; a part or
   * a ring to one member. False when refused.
   */
  'circles:call-send': (
    input:
      | { key: string; topic: 'call.state'; state: CallState; to?: string }
      | { key: string; topic: 'call.part'; to: string; part: CallPart }
      | { key: string; topic: 'call.ring'; to: string; ring: CallRingMessage }
  ) => boolean;
  /** Log a call connection's connect or end as metadata; false when the event is wrong. */
  'circles:call-log': (input: CallLogInput) => boolean;
  /** A call tunnel to one member, for calls and the check: its local port after `open`, counts otherwise. */
  'circles:call-tunnel': (input: {
    action: 'open' | 'stats' | 'close';
    key: string;
    to: string;
    tunnel: number;
    /** One of the member's devices (64 hex); without it, the first connected one. */
    device?: string;
  }) => CirclesResult<{ port?: number; stats?: CallTunnelStats | null }>;
  /** Log one check result as metadata, with CPU use and the Circles connection to `to`; returns what was logged, or null. */
  'circles:call-check-result': (input: { key: string; to: string; result: CallCheckResult }) => CallCheckResult | null;
  /** Log one sample of a connection being measured; false when the check is off or the sample is wrong. */
  'circles:call-check-sample': (input: CallCheckSample) => boolean;
  /** Save this Mac's call check report where the tester picks; the label names the network. */
  'circles:call-check-export': (input: {
    label: string;
    results: CallCheckResult[];
  }) => PlainResult<{ path?: string; canceled?: boolean }>;
}

/** Events Circles' main code sends to the renderer. */
export interface CirclesEventChannels {
  /** A notification was clicked: open this message. */
  'circles:open-message': { circleKey: string; channel: string; ref: CircleMessageRef };
  'circles:state': CirclesState;
  /** One channel's new, changed and settled-away messages. */
  'circles:chat-event': CircleChatUpdate;
  /** A Circle's channels may have changed: added, renamed or removed. */
  'circles:chat-channels': { circleKey: string };
  /** A shared folder or an offer changed; `key` is the folder's, or empty when this Mac left a Circle and several ended. */
  'circles:folder-changed': { key: string };
  /** An offer appeared, changed or went, or this user started or stopped using one. */
  'circles:services-changed': void;
  /** A member's typing or read mark, from a peer signal. */
  'circles:chat-presence': CircleChatPresence;
  /** A direct message arrived, changed, was unsent or ended, or the other person is typing. */
  'circles:dm-event': DirectEvent;
  /** One part of a member's call check message. */
  'circles:call-signal': { circleKey: string; from: string; part: CallPart };
  /** A member's call signal; `device` is the device of theirs it came from. */
  'circles:call':
    | { circleKey: string; from: string; device: string; topic: 'call.state'; state: CallState }
    | { circleKey: string; from: string; device: string; topic: 'call.part'; part: CallPart }
    | { circleKey: string; from: string; device: string; topic: 'call.ring'; ring: CallRingMessage };
}
