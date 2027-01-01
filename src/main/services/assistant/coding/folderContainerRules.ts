/**
 * When folder containers start and go (ADR 0028 §14): the state in, the actions out. Pure, so
 * every rule is tested without an engine or a clock.
 */

const MINUTE = 60_000;

const FOLDER_IDLE_MS = 15 * MINUTE;
export const FOLDER_LIMIT = 3;
/** How long a command that a finished task left running keeps its container. */
const LEFT_OVER_COMMAND_MS = 60 * MINUTE;
const NOT_ANSWERING_MS = 5 * MINUTE;
export const FOLDER_SWEEP_MS = 5 * MINUTE;
/** `opencode-mcp` touches a lease every 30 seconds (change request 0071 R3). */
export const LEASE_FRESH_MS = 2 * MINUTE;
/** How long the sessions of a removed folder are kept. */
const SESSIONS_KEPT_MS = 30 * 24 * 60 * MINUTE;

export type RemovalRule =
  | 'ungranted'
  | 'folder-missing'
  | 'exited'
  | 'not-answering'
  | 'covered'
  | 'out-of-date'
  | 'left-over-command'
  | 'idle'
  | 'limit';

/** Removed only if a last look finds the container still not working. The others go regardless. */
const SOFT_RULES: ReadonlySet<RemovalRule> = new Set(['covered', 'out-of-date', 'left-over-command', 'idle', 'limit']);

export function needsLastCheck(rule: RemovalRule): boolean {
  return SOFT_RULES.has(rule);
}

export type FailReason = 'folder-missing' | 'exited' | 'not-answering' | 'start';

export interface FolderContainerState {
  id: string;
  /** `covered`: a grant that now sits inside another granted folder, whose container new tasks use. */
  granted: 'yes' | 'covered' | 'no';
  /** The granted folder is no longer on disk. */
  missing: boolean;
  exited: boolean;
  /** Started with today's mounts and OpenCode config. */
  current: boolean;
  /** Started for the lease that is still held. */
  startedForLease: boolean;
  leased: boolean;
  /** Whether a session runs, or null when the container didn't say. */
  active: boolean | null;
  /** A command some session started still runs. */
  commands: boolean;
  /** When it last had a lease or a running session. */
  lastActiveAt: number;
  /** Since when it hasn't answered, or null when it does. */
  failingSince: number | null;
}

export interface FolderRulesState {
  now: number;
  containers: readonly FolderContainerState[];
  /** Granted folders some task holds a lease on, the longest wait first. */
  wanted: readonly { id: string; missing: boolean; failed: boolean }[];
  /** Session folders of removed grants. */
  removedSessions: readonly { id: string; removedAt: number }[];
}

export type FolderAction =
  | { type: 'remove'; id: string; rule: RemovalRule }
  | { type: 'start'; id: string }
  | { type: 'wait'; id: string }
  | { type: 'fail'; id: string; reason: FailReason }
  | { type: 'forget-sessions'; id: string };

/** A container that can't say counts as working, until {@link NOT_ANSWERING_MS} settles it. */
export function isFolderWorking(container: FolderContainerState, now: number): boolean {
  if (container.leased || container.active !== false) return true;
  return container.commands && now - container.lastActiveAt < LEFT_OVER_COMMAND_MS;
}

function removalRule(container: FolderContainerState, now: number): RemovalRule | null {
  if (container.granted === 'no') return 'ungranted';
  if (container.missing) return 'folder-missing';
  if (container.exited) return 'exited';
  if (container.failingSince !== null && now - container.failingSince >= NOT_ANSWERING_MS) return 'not-answering';
  if (isFolderWorking(container, now)) return null;
  if (container.granted === 'covered') return 'covered';
  if (!container.current) return 'out-of-date';
  if (container.commands) return 'left-over-command';
  return now - container.lastActiveAt >= FOLDER_IDLE_MS ? 'idle' : null;
}

/** Why the task holding this container's lease can't go on once it is removed, or null when it can. */
function failureOf(container: FolderContainerState, rule: RemovalRule): FailReason | null {
  if (!container.leased) return null;
  if (rule === 'not-answering' || rule === 'folder-missing') return rule;
  // One that was started for this lease and died would only die again.
  return rule === 'exited' && container.startedForLease ? 'exited' : null;
}

/** Removals come first, so a start always finds the room it was promised. */
export function decideFolderActions(state: FolderRulesState): FolderAction[] {
  const { now } = state;
  const removals: FolderAction[] = [];
  const rest: FolderAction[] = [];
  const failed = new Set<string>();
  const fail = (id: string, reason: FailReason) => {
    failed.add(id);
    rest.push({ type: 'fail', id, reason });
  };

  const kept: FolderContainerState[] = [];
  for (const container of state.containers) {
    const rule = removalRule(container, now);
    if (rule === null) {
      kept.push(container);
      continue;
    }
    removals.push({ type: 'remove', id: container.id, rule });
    const reason = failureOf(container, rule);
    if (reason) fail(container.id, reason);
  }

  const idle = kept
    .filter((container) => !isFolderWorking(container, now))
    .sort((left, right) => left.lastActiveAt - right.lastActiveAt);
  let running = kept.length;
  for (const { id, missing, failed: already } of state.wanted) {
    if (already || failed.has(id) || kept.some((container) => container.id === id)) continue;
    if (missing) {
      fail(id, 'folder-missing');
      continue;
    }
    if (running >= FOLDER_LIMIT) {
      const longestIdle = idle.shift();
      if (!longestIdle) {
        rest.push({ type: 'wait', id });
        continue;
      }
      removals.push({ type: 'remove', id: longestIdle.id, rule: 'limit' });
      running -= 1;
    }
    rest.push({ type: 'start', id });
    running += 1;
  }

  for (const { id, removedAt } of state.removedSessions) {
    if (now - removedAt >= SESSIONS_KEPT_MS && !state.containers.some((container) => container.id === id)) {
      rest.push({ type: 'forget-sessions', id });
    }
  }
  return [...removals, ...rest];
}
