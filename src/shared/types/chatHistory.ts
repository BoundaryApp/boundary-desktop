import type { IpcOutcome } from '../ipc/result';

/** Moving chat history between installs (ADR 0070). The renderer sees counts and paths only. */

/** One Hermes profile's share of an export, from `sessions.sh export`'s `profile` line. */
export interface ChatHistoryProfileCount {
  /** The Hermes profile: `default` for the built-in agent and rooms, else an agent's slug. */
  profile: string;
  /** The agent's name for the profile, when Boundary has a record of it. */
  label: string | null;
  sessions: number;
  messages: number;
}

/**
 * One Hermes profile's result from `sessions.sh import` (stack v0.3.17). Session ids stay in
 * the main process; the renderer gets counts.
 */
export interface ChatHistoryImportCount {
  profile: string;
  label: string | null;
  /** Sessions the export holds for this profile. */
  sessions: number;
  /** This install has no such profile (`profile_missing`), so none of its sessions moved. */
  missing: boolean;
  imported: number;
  /** Already here, so left as they were. */
  skipped: number;
  /** Imported under `<title> (<id tail>)` because the title was taken here. Part of `imported`. */
  renamed: number;
  /** Deleted on this install, so not brought back. */
  refused: number;
  /** Over Hermes' per-session import limits (10,000 messages or 5 MB). */
  tooLarge: number;
  /** Entries the stack couldn't read. */
  invalid: number;
  /** Not imported because the write failed; importing again retries them. */
  failed: number;
}

/** One profile in the review before an import (ADR 0070 §5), from `manifest.json`. */
export interface ChatHistoryReviewProfile {
  profile: string;
  /** The agent's name here, or its exported name when this install lacks it. */
  label: string | null;
  /** Sessions the export holds for this profile. */
  sessions: number;
  /** This install has the profile, so its chats can be imported. */
  here: boolean;
  /** The exported agent, offered for creating when this install lacks the profile (ADR 0070 §6). */
  create: { displayName: string; role: string } | null;
}

/** What Boundary did with `boundary.json` after the stack's import (ADR 0070 §8, §10). */
export interface ChatHistoryReapplied {
  /** Chats that got their agent, project, room or other records from the export. */
  sessions: number;
  rooms: number;
  writingVoices: number;
  /** Projects this Mac has no match for; their chats are under No project. */
  projectsNotFound: string[];
}

/** Where the one history action stands. Main keeps the latest and sends each change. */
export type ChatHistoryState =
  | { phase: 'idle' }
  | { phase: 'exporting'; folder: string; profiles: ChatHistoryProfileCount[]; cancelling: boolean }
  | { phase: 'exported'; folder: string; profiles: ChatHistoryProfileCount[]; sessions: number; messages: number }
  | {
      phase: 'review';
      folder: string;
      profiles: ChatHistoryReviewProfile[];
      /** Whether the folder has a `boundary.json` Boundary could read. */
      boundaryFile: 'ok' | 'missing' | 'unreadable';
    }
  | { phase: 'importing'; folder: string; profiles: ChatHistoryImportCount[]; cancelling: boolean }
  | {
      phase: 'imported';
      folder: string;
      profiles: ChatHistoryImportCount[];
      /**
       * The import lines lacked v0.3.17's id lists, so the stack is older and fails a batch on
       * a title this install already holds instead of renaming it.
       */
      olderStack: boolean;
      /** Names of the agents this import created. */
      agentsCreated: string[];
      /** Agents that couldn't be created, with the reason. Their chats didn't move. */
      agentsNotCreated: { name: string; error: string }[];
      /** Null when the folder has no readable `boundary.json`. */
      reapplied: ChatHistoryReapplied | null;
    }
  | { phase: 'cancelled'; action: 'export' | 'import' }
  | { phase: 'failed'; error: string };

export interface ChatHistoryStatus {
  state: ChatHistoryState;
  /**
   * Why both actions are unavailable on this stack host (ADR 0070 §13), or null when they
   * aren't refused for that reason.
   */
  unavailable: string | null;
}

/** Starting an export or import. `started` is false when the folder dialog was closed without a choice. */
export type ChatHistoryStart = IpcOutcome<{ started: boolean }>;

/** The choices made in the review: the profiles whose agents to create first. */
export interface ChatHistoryImportChoices {
  createAgents: string[];
}
