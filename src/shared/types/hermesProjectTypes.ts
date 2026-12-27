import type { IpcResult } from '../ipc/result';
import type { CodingAgentBusy } from './codingFolders';
import type { ProjectCreateWhenBusy } from './projectCreate';
import type { ProjectInferencePin } from './inference';

/** ADR 0024: a project move, or a DM's folder change, shown in the transcript only. */
export interface SessionProjectMark {
  id: string;
  at: string;
  /** `moved` re-files a chat or channel; `folder` changes the folder a DM works in. */
  kind: 'moved' | 'folder';
  fromProjectId: string | null;
  toProjectId: string | null;
  /** Names and path when the mark was made, so it still reads after a project is removed. */
  fromName?: string;
  toName?: string;
  toPath?: string;
}

/** Re-file conversations under a project, or under No project with `projectId: null`. */
export interface HermesMoveToProjectPayload {
  sessionIds: string[];
  projectId: string | null;
  /** A chat with no messages yet is re-filed without a transcript mark (its composer chip). */
  quiet?: boolean;
}

/** One conversation's move, enough to undo it. */
export interface HermesProjectMove {
  sessionId: string;
  fromProjectId: string | null;
  toProjectId: string | null;
  /** Empty for a quiet move, which leaves no mark. */
  markId: string;
}

export type HermesMoveToProjectResult = IpcResult<{
  /** Conversations that changed; ones already in the target are left out. */
  moved: HermesProjectMove[];
  /** Set when a turn is running in one of the conversations; nothing moved. */
  errorCode?: 'running' | 'not-found';
}>;

export interface HermesUndoProjectMovePayload {
  moves: HermesProjectMove[];
}

/**
 * Project row for Workbench. `kind: 'empty'` is the AssistantData library
 * (`…/projects/<slug>`); `host-folder` is an out-of-tree Mac path bind-mounted
 * at the same container path. `hermesProjectId` may be a gateway UUID or a
 * synthetic `fs:/opt/projects/<slug>` id before lazy materialize.
 */
export interface HermesProjectRecord {
  id: string;
  name: string;
  hostPath: string;
  containerPath: string;
  slug: string;
  hermesProjectId?: string | null;
  /**
   * The `/opt/projects/<slug>` path a folder project had before it moved to its own path
   * (ADR 0080 §8), so paths the agent wrote then still resolve (§9).
   */
  legacyContainerPath?: string;
  kind: 'host-folder' | 'empty';
  /** Pin or inherit; default `{ mode: 'inherit' }` on create/merge. */
  inference?: ProjectInferencePin;
  /** The coding agent may work in this project's folder (ADR 0028). Missing means off. */
  codingEnabled?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type HermesProjectsListResult = IpcResult<{
  projects: HermesProjectRecord[];
  activeId: string | null;
  connecting?: boolean;
  rpcAvailable?: boolean;
}>;

export interface HermesProjectCreateHostPayload {
  hostPath: string;
  name?: string;
  /** Omitted ⇒ inherit (AC 17). */
  inference?: ProjectInferencePin;
  /** Main sends `hermes-projects:create-progress` events with this id while the create runs. */
  runId?: string;
  /** Let the coding agent work in the folder, in the same restart as the mount. */
  coding?: boolean;
  /**
   * When `coding` is on and a coding task is running. Omitted ⇒ the create is refused with
   * `codingBusy`, so the renderer can ask.
   */
  whenCodingBusy?: ProjectCreateWhenBusy;
}

export interface HermesProjectCreateEmptyPayload {
  name: string;
  /** Omitted ⇒ inherit (AC 17). */
  inference?: ProjectInferencePin;
}

/** The project the rail shows. It never changes an open chat (ADR 0024 §3). */
export interface HermesProjectSelectPayload {
  projectId: string | null;
}

export interface HermesProjectChangeFolderPayload {
  projectId: string;
  hostPath: string;
}

export interface HermesProjectRemovePayload {
  projectId: string;
  /** The typed project name, when the review asks for it (ADR 0067 §3). */
  confirmName?: string;
  /** Stop a running coding task to turn the project's coding off (ADR 0067 §2.1). */
  stopRunningTask?: boolean;
}

export interface HermesProjectRemoveResult extends HermesProjectsListResult {
  /** The project's record is gone. */
  removed?: boolean;
  /** A Boundary-made project's folder went to the Trash. */
  trashed?: boolean;
  /** Set when the removal was refused because a coding task is running. */
  busy?: CodingAgentBusy;
}

/** What the Remove project sheet shows before it asks (ADR 0067 §2, §3). */
export type HermesProjectRemoveInspect = IpcResult<{
  projectId: string;
  name: string;
  kind: 'host-folder' | 'empty';
  hostPath: string;
  /** Why removal isn't possible now: a running reply or a remote stack host. */
  refusal?: string;
  /** The folder's contents, for a Boundary-made project only. */
  files?: number;
  bytes?: number;
  lastChanged?: string | null;
  truncated?: boolean;
  isGit?: boolean;
  unpushed?: number;
  onlyStartCommit?: boolean;
  dirtyCount?: number;
  requiresTypedName: boolean;
}>;

export interface HermesProjectPatchPayload {
  projectId: string;
  inference: ProjectInferencePin;
}

export type HermesProjectResult = IpcResult<{
  project?: HermesProjectRecord;
  projects?: HermesProjectRecord[];
  activeId?: string | null;
  connecting?: boolean;
  rpcAvailable?: boolean;
  /** Set when a create with coding was refused because a coding task is running. */
  codingBusy?: CodingAgentBusy;
  /** The project was made, but the coding agent can't open its folder. */
  codingError?: string;
  /** A folder create that was given up: the sheet closes rather than offering Try again. */
  gaveUp?: boolean;
}>;

/** Mount honesty for one sources.yaml row (0013). */
export type HermesSourceVisibility = 'hub' | 'readonly' | 'writable' | 'unmounted';

export type HermesSourceRetrieval = 'files' | 'lightrag' | 'both';

export type HermesSourceNextTone = 'deny' | 'warn' | 'ok';

export interface HermesSourceSpec {
  id: string;
  path: string;
  retrieval: HermesSourceRetrieval;
  include: string[];
  exclude: string[];
}

export interface HermesSourceRow {
  id: string;
  path: string;
  hostPath: string;
  retrieval: HermesSourceRetrieval;
  visibility: HermesSourceVisibility;
  isHub: boolean;
}

export interface HermesSourceNextStep {
  tone: HermesSourceNextTone;
  title: string;
  body: string;
  commands?: string;
}

export interface HermesProjectSourcesInspect {
  projectId: string;
  stale: boolean;
  sources: HermesSourceRow[];
  nextStep?: HermesSourceNextStep;
}

export type HermesProjectSourcesResult = IpcResult<{
  inspect?: HermesProjectSourcesInspect;
  canceled?: boolean;
}>;

export interface HermesProjectSourcesInspectPayload {
  projectId: string;
}

/** Add an extra folder. With `hostPath`, skip the picker (the add sheet already chose it). */
export interface HermesProjectSourcesAddPayload {
  projectId: string;
  hostPath?: string;
}

export interface HermesProjectSourcesRemovePayload {
  projectId: string;
  sourceId: string;
}

/** One level of a project source folder (ADR 0078 §4). `relPath` is '' for the folder itself. */
export interface HermesProjectFolderPayload {
  projectId: string;
  sourceId: string;
  relPath: string;
  /** List `.git`, `node_modules` and dotfiles instead of only counting them. */
  includeHidden?: boolean;
}

export interface HermesProjectFolderEntry {
  name: string;
  kind: 'dir' | 'file';
  /** Last change in ms since the epoch; null when it couldn't be read. */
  modifiedMs: number | null;
}

export type HermesProjectFolderResult = IpcResult<{
  /** Subfolders first, then files, each by name. */
  entries?: HermesProjectFolderEntry[];
  /** Entries left out because they are hidden; 0 when `includeHidden` was set. */
  hidden?: number;
  /** More entries than the listing returns at most. */
  truncated?: boolean;
}>;

/** Open a file in its default app, or show it in Finder with `reveal`. */
export interface HermesProjectFileOpenPayload {
  projectId: string;
  sourceId: string;
  relPath: string;
  reveal?: boolean;
}

/** Read a project file for the Project tab's preview (ADR 0078 §6). */
export interface HermesProjectFileReadPayload {
  projectId: string;
  sourceId: string;
  relPath: string;
}

/** What the preview shows: Markdown, plain text or an image; null shows name, size and kind. */
export type HermesProjectFilePreview =
  | { kind: 'markdown'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'image'; dataUrl: string };

export type HermesProjectFileReadResult = IpcResult<{
  name?: string;
  size?: number;
  /** A short kind for people, such as "Markdown" or "PNG image". */
  kindLabel?: string;
  modifiedMs?: number | null;
  preview?: HermesProjectFilePreview | null;
  /** Why there is no preview, when there is a reason worth saying (too large). */
  note?: string;
}>;

/** Find files by name in every folder of a project (ADR 0078 §5). */
export interface HermesProjectFileSearchPayload {
  projectId: string;
  query: string;
}

export interface HermesProjectFileSearchMatch {
  sourceId: string;
  relPath: string;
  modifiedMs: number | null;
}

export type HermesProjectFileSearchResult = IpcResult<{
  /** The best matches, at most 12: the name itself, then a prefix, a word start, anywhere. */
  matches?: HermesProjectFileSearchMatch[];
  /** How many names matched among the files looked at. */
  total?: number;
  /** The search stopped at its cap, so some folders weren't looked at in full. */
  truncated?: boolean;
}>;

export interface HermesProjectSourcesRevealPayload {
  projectId: string;
  sourceId?: string;
}
