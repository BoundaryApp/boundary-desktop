/**
 * Fixed labels on the chat screen that something besides the component drawing them matches: test
 * runs find controls and read lines by them. One place, so a reword reaches both.
 */
import { FILE_MANAGER } from '../thisHost';

// ── Sidebar and the project panel ───────────────────────────────────────────

export const HIDE_SIDEBAR = 'Hide sidebar';
export const KEEP_SIDEBAR_OPEN = 'Keep sidebar open';

/** The Files switch: files this chat changed or the user opened, or the project's folders. */
export const FILES_VIEW_LABELS = { recent: 'Recent', all: 'All files' } as const;
export const FROM_THIS_CHAT = 'From this chat';
export const YOU_OPENED = 'You opened';
/** The badge on a file the chat changed. */
export const FILE_CHANGED = 'Changed';
export const MATCHING_FILES = 'Matching files';
export const noFileMatches = (query: string): string => `No file name contains “${query}”.`;
/** A folder's button in All files, by its source id. */
export const showFilesIn = (source: string): string => `Show files in ${source}`;
export const showMore = (count: number): string => `Show ${count} more`;
export const HIDDEN_SHOWN = 'Hidden items shown';
export const hiddenItems = (count: number): string => `${count} hidden ${count === 1 ? 'item' : 'items'}`;
/** The button after the hidden-items line. */
export const HIDDEN_TOGGLE = { show: 'Show', hide: 'Hide' } as const;

// ── A file: its row, its preview and its chip in the composer ───────────────

export const ADD_TO_CHAT = 'Add to chat';
export const OPEN_FILE = 'Open';
export const SHOW_IN_FILE_MANAGER = `Show in ${FILE_MANAGER}`;
export const previewFile = (name: string): string => `Preview ${name}`;
export const addFileToChat = (name: string): string => `Add ${name} to chat`;
export const openFileNamed = (name: string): string => `Open ${name}`;
export const showFileInManager = (name: string): string => `Show ${name} in ${FILE_MANAGER}`;
export const removeFromMessage = (name: string): string => `Remove ${name} from the message`;
/** The strip under a reply that lists what the turn wrote. */
export const FILES_WRITTEN = 'Files written';

// ── The thread and the composer ─────────────────────────────────────────────

export const CONTINUE_REPLY = 'Continue';
export const EDIT_MESSAGE = 'Edit';
export const RETRY_REPLY = 'Retry';
export const BRANCH_CHAT = 'Branch to new chat';
export const BRANCHED = 'Branched into a new chat';
export const RUN_HELD_NOW = 'Run now';
export const CANCEL_HELD = 'Cancel';
/** The rail and All chats, beside a held chat's hollow dot. */
export const HELD_MARK = 'Held';
/** A held message with no place in line yet, and a running turn waiting at the router's gate. */
export const WAITING_FOR_MODEL = 'Waiting for the model';
export const CANCEL_TOO_LATE = 'Too late to cancel. Your message is already on its way.';
export const CANCELLED_TO_NEXT_CHAT = 'Message cancelled. Its text is in your next new chat.';
export const CANCEL_FAILED = 'Couldn’t cancel your message.';
export const QUEUE_LABEL = 'Queued messages';
export const QUEUE_PAUSED_LABEL = 'Queued messages, paused';
/** The stop button's tip while the run waits for an approval. */
export const STOP_HELD_TIP = 'Stop · denies the pending request · Esc';
export const WRITING_VOICES = 'Writing voices';
/** The line under a reply written in a picked voice. */
export const replyVoiceLine = (voice: string): string => `In ${voice} voice`;
