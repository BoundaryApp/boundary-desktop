/** Host bridge (ADR 0027): Boundary-owned approvals for host capabilities Hermes asks for. */

export type HostBridgeApprovalChoice = 'allow' | 'always' | 'deny';

/** Sent to the renderer. Every field is Boundary's own reading of the call, never agent text alone. */
export interface HostBridgeApprovalEvent {
  id: string;
  /** Capability the grant would cover, e.g. `notify`. */
  capability: string;
  /** Short label for the card's kicker, e.g. "Show a notification". */
  title: string;
  /** What will happen, rendered as preformatted text. */
  detail: string;
  /** What "Always allow" would cover, for the confirm step. Absent when the call asks every time. */
  alwaysDescription?: string;
  choices: HostBridgeApprovalChoice[];
  /** Epoch ms after which Boundary answers "deny" for the user. */
  expiresAt: number;
  /** Set for a `host_run` change that can't be undone (ADR 0077 §4): the card shows this instead of `detail`. */
  consequence?: HostConsequence;
}

/** What a consequence card shows, all from Boundary's own reading of the call. */
export interface HostConsequence {
  /** Second line: what can't be undone and why. */
  loss: string;
  /** Files the call changes: home-relative paths, size in bytes or null for folders and unknowns. */
  items: { label: string; size: number | null }[];
  /** Items left off the list. */
  more: number;
  /** The exact command, shown verbatim; only where Boundary can't name the files. */
  command?: string;
  /** Do it hands the command back to the agent for the person instead of running it. */
  handBack?: boolean;
}

export interface HostBridgeApprovalRespondPayload {
  id: string;
  choice: HostBridgeApprovalChoice;
}

/** Boundary's browser for Hermes (ADR 0027 §4, §6). */
export interface HostBridgeBrowserSettings {
  /** Hermes drives Boundary's Chrome instead of its own headless one. Off until the user turns it on. */
  enabled: boolean;
  /** Sites Hermes may not open; `null` means the default list. */
  blocked: string[] | null;
  /** When not empty, the only sites Hermes may open. */
  allowed: string[];
}

export interface BoundaryBrowserState {
  settings: HostBridgeBrowserSettings;
  /** The blocked list in effect (the default list when `settings.blocked` is null). */
  effectiveBlocked: string[];
  defaultBlocked: string[];
  chromeInstalled: boolean;
  running: boolean;
  /** CDP connections Hermes has open right now. */
  clients: number;
}

export interface BoundaryBrowserUpdateResult {
  state: BoundaryBrowserState;
  /** Set when the settings saved but Hermes couldn't be updated yet (it will be on next start). */
  hermesError?: string;
}

/** A standing permission the user gave Hermes (ADR 0027 §7). */
export interface HostBridgeGrant {
  /** e.g. `notify`, `open_url`, `clipboard_write`, `read_file`. */
  capability: string;
  /** `*` covers every call of the capability; otherwise a site or a file path. */
  resource: string;
  createdAt: string;
  /** ISO time, or null for no expiry. */
  expiresAt: string | null;
}

/**
 * Whether Hermes can use Boundary's host tools right now. `waiting`: the bridge is up but Hermes
 * hasn't listed its tools since it started (Hermes retries a missing server only every few
 * minutes). `off`: the bridge isn't running. `stopped`: it isn't running because the user
 * stopped computer access (Stop agent), which lasts until they turn it back on.
 */
export type HostToolsState = 'off' | 'waiting' | 'connected' | 'stopped';

/**
 * How far the agent reaches on this computer through `host_run` (ADR 0077 §4–§5). Standard hides
 * private folders and the floor; Full access hides only the floor, and on macOS only while
 * Boundary has Full Disk Access (until then calls run as Standard).
 */
export type HostAccessLevel = 'off' | 'standard' | 'full';

/** Whether macOS has given Boundary Full Disk Access, as checked by opening the TCC database. */
export type FullDiskAccess = 'granted' | 'missing';

/** One kind of folder `host_run` can't read, as Settings → Computer access lists it. */
export interface HostAccessHiddenGroup {
  label: string;
  /** Home-relative paths start with `~/`. */
  paths: string[];
}

export interface HostAccessView {
  /** The feature flag is on and this is a Mac, so the level can be set. */
  available: boolean;
  /** The level the user chose. */
  level: HostAccessLevel;
  /** The level calls run at: Standard while Full waits for Full Disk Access on macOS. */
  effective: HostAccessLevel;
  /**
   * Whether Boundary has Full Disk Access; null off macOS, where there is no grant. On macOS the
   * grant is checked only while the level is Full, so below Full it reads 'unchecked'.
   */
  fullDiskAccess: FullDiskAccess | 'unchecked' | null;
  /** Set when the level is above Off but `host_run` can't run now, saying why. */
  unavailableReason: string | null;
  /** What `host_run` can't read at the level in effect. */
  hidden: HostAccessHiddenGroup[];
}

/** What a `host_run` call does to one path (host access phase 2). */
export type WriteOp = 'modify' | 'create' | 'delete' | 'delete-tree' | 'create-dir';

/** One item inside a folder a call left behind, with a path relative to the folder. */
export interface HostFolderItem {
  path: string;
  kind: 'file' | 'folder' | 'link';
  size: number | null;
  /** SHA-256 of a file's contents; null for other kinds and for files over 64 MB. */
  hash: string | null;
  /** Set only for a file with no hash, which is compared by size and mtime. */
  mtimeMs: number | null;
  /** A link's target. */
  target: string | null;
}

/** One path a call changed, with what the call left there, read from disk when the call ended. */
export interface HostChangeFile {
  path: string;
  op: WriteOp;
  /**
   * What the call left at the path: nothing, a file, a folder or a link. Undo asks if it differs.
   * `unknown` when Boundary couldn't read it (no permission, or it went while being read); it never
   * matches, so Undo always asks.
   */
  afterKind: 'absent' | 'file' | 'folder' | 'link' | 'unknown';
  /** SHA-256 of the contents after the call; null unless a file of at most 64 MB. */
  afterHash: string | null;
  afterSize: number | null;
  afterMtimeMs: number | null;
  /** A folder's permission bits, kept only for a `modify` of a folder (`chmod`, `touch`). */
  afterMode?: number | null;
  /** A link's target. */
  afterTarget: string | null;
  /** What a folder held; null when it isn't one or held more than 20,000 items (Undo then asks). */
  afterListing: HostFolderItem[] | null;
}

/** One call that changed files, kept for 7 days so Undo can put the originals back. */
export interface HostChangeEntry {
  id: string;
  /** ISO time Boundary began the call, when it kept the originals. */
  at: string;
  command: string;
  cwd: string;
  tool: 'host_run' | 'write_file';
  /** The chat's stored session id; null when the call couldn't be tied to one. */
  sessionId: string | null;
  turnKey: string | null;
  files: HostChangeFile[];
  undoneAt: string | null;
}

/** The changes of one chat turn, for the Undo line under it. */
export interface HostTurnChanges {
  sessionId: string;
  turnKey: string;
  /**
   * ISO time of the turn's latest change (the newest entry's `at`). Not the turn's end: the Undo
   * line goes where the chat says the turn ended.
   */
  endedAt: string;
  /** Distinct paths changed across the turn's calls, not counting folders the turn created. */
  fileCount: number;
  /** Set once every call of the turn is undone. */
  undoneAt: string | null;
  /** Distinct paths put back so far, not counting folders; null while nothing is undone. */
  undoneCount: number | null;
  /** A call of the turn is still running, so Undo refuses. */
  running: boolean;
}

/**
 * A path Undo left alone. `changed-since`: it differs from what the call left; `missing`: it is
 * gone; `moved`: its folder is gone, resolves somewhere other than when the call ran, or resolves
 * into a folder Boundary never writes to. `canForce` false offers only "Keep it", and main refuses
 * a forced Undo of it too: a `moved` path, and a folder the call created that holds anything now.
 */
export interface UndoConflict {
  path: string;
  /** What Undo reverses at the path: for `create` and `create-dir`, forcing deletes it. */
  op: WriteOp;
  why: 'changed-since' | 'missing' | 'moved';
  canForce: boolean;
}

/** `pending` is set when a call of the selection is still running: nothing was undone. */
export type UndoResult = {
  restored: string[];
  conflicts: UndoConflict[];
  pending?: true;
};

/**
 * `host-bridge:changes-list`. With a session id, `entries` and `turns` are that chat's; without,
 * `entries` holds every entry (newest first) and `turns` is empty.
 */
export interface HostChangesListing {
  entries: HostChangeEntry[];
  turns: HostTurnChanges[];
  /** Bytes the restore area holds as copies (clones count nothing), against the 10 GB cap. */
  copiedBytes: number;
  /** The restore area's total copy cap in bytes, so the screen shows the cap main enforces. */
  capBytes: number;
}
