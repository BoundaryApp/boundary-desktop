/**
 * A chat agent's skill write that Hermes staged until the owner approves it (CR 0055). With
 * `skills.write_approval` on, `skill_manage` stages the whole call and returns
 * `{staged: true, pending_id}`; the card shows the call's own args, and Save or Don't save
 * sends `/skills approve|reject <id>`.
 */

import { isRecord } from './utils/isRecord';
import { isOneOf } from './utils/isOneOf';

export type SkillWriteAction = 'create' | 'patch' | 'edit' | 'write_file' | 'remove_file' | 'delete';

export interface SkillWriteOp {
  action: SkillWriteAction;
  name: string;
  content?: string;
  category?: string;
  filePath?: string;
  fileContent?: string;
  oldString?: string;
  newString?: string;
  replaceAll?: boolean;
}

export interface StagedSkillWrite {
  pendingId: string;
  sessionId: string;
  requestId: string;
  ops: SkillWriteOp[];
  /** The same turn ran web_search, web_extract or a browser_* tool (before or beside this call). */
  readWeb: boolean;
  /** Operations of the call the card can't show (an unknown action, a malformed entry). */
  unreadableOps: number;
  stagedAt: number;
  /**
   * A write Boundary learned of from `/skills pending` rather than from its turn (staged before a
   * restart, or by Hermes's background review). The card shows Hermes's own diff of it.
   */
  recovered?: RecoveredSkillWrite;
}

export interface RecoveredSkillWrite {
  /** Hermes's one-line gist, e.g. `create 'tidy' — Tidy notes (120 chars)`. */
  summary: string;
  /** `/skills diff <id>` without its heading line: full text for a create, else unified diffs. */
  diff: string;
  /** Staged by Hermes's background review, not by a chat turn (`[auto]` in the list). */
  background: boolean;
}

/** One line of `/skills pending`. */
export interface PendingSkillWriteLine {
  pendingId: string;
  summary: string;
  background: boolean;
}

export type SkillWriteChoice = 'approve' | 'reject';

export type SkillWriteOutcome = 'saved' | 'discarded' | 'gone' | { failed: string };

export interface SkillWriteResolvePayload {
  pendingId: string;
  choice: SkillWriteChoice;
}

/** Hermes's tool for writing skills. */
export const SKILL_MANAGE_TOOL = 'skill_manage';

const ACTIONS: readonly SkillWriteAction[] = ['create', 'patch', 'edit', 'write_file', 'remove_file', 'delete'];

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/** The pending id of a staged `skill_manage` result (an object, or its JSON text). */
export function stagedPendingId(result: unknown): string | null {
  let value = result;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const record = asRecord(value);
  if (!record || record.staged !== true) return null;
  return typeof record.pending_id === 'string' && record.pending_id ? record.pending_id : null;
}

function readOp(raw: unknown): SkillWriteOp | null {
  const op = asRecord(raw);
  if (!op) return null;
  const action = op.action;
  const name = op.name;
  if (!isOneOf(ACTIONS, action)) return null;
  if (typeof name !== 'string' || !name) return null;
  const text = (key: string) => (typeof op[key] === 'string' ? (op[key] as string) : undefined);
  const out: SkillWriteOp = { action, name };
  const fields: Array<[keyof SkillWriteOp, string]> = [
    ['content', 'content'],
    ['category', 'category'],
    ['filePath', 'file_path'],
    ['fileContent', 'file_content'],
    ['oldString', 'old_string'],
    ['newString', 'new_string'],
  ];
  for (const [field, key] of fields) {
    const value = text(key);
    if (value !== undefined) (out as unknown as Record<string, unknown>)[field] = value;
  }
  if (typeof op.replace_all === 'boolean') out.replaceAll = op.replace_all;
  return out;
}

/**
 * The operations of a `skill_manage` call: its `operations` list, or the legacy flat shape
 * (top-level `action` and `name`). Unknown actions are dropped.
 */
export function skillWriteOps(args: Record<string, unknown> | undefined): SkillWriteOp[] {
  if (!args) return [];
  if (Array.isArray(args.operations)) {
    return args.operations.map(readOp).filter((op): op is SkillWriteOp => op !== null);
  }
  const flat = readOp(args);
  return flat ? [flat] : [];
}

/** How many operations a `skill_manage` call carries, readable or not. */
export function skillWriteOpCount(args: Record<string, unknown> | undefined): number {
  if (!args) return 0;
  if (Array.isArray(args.operations)) return args.operations.length;
  return args.action !== undefined ? 1 : 0;
}

/** The `description:` line of a SKILL.md's frontmatter. */
export function skillDescription(skillMd: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
  if (!match) return null;
  const line = /^description:\s*(.+)$/m.exec(match[1]);
  if (!line) return null;
  const value = line[1]
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
  return value || null;
}

/** Hermes's own web tools, and the stack's SearXNG ones, which it offers in their place. */
const WEB_TOOLS = new Set([
  'web_search',
  'web_extract',
  'mcp__searxng__searxng_web_search',
  'mcp__searxng__web_url_read',
]);

/** A tool whose output is text from the web: a search, a page read, or a browser tool. */
export function readsWeb(toolName: string): boolean {
  return WEB_TOOLS.has(toolName) || toolName.startsWith('browser_');
}

/**
 * What a `/skills approve|reject <id>` reply means (hermes_cli/write_approval_commands.py).
 * `Approved 0` lists each failure as `  <id>: <error>`.
 */
export function skillWriteOutcome(choice: SkillWriteChoice, output: string): SkillWriteOutcome {
  const text = output.trim();
  if (/^No pending skills write/i.test(text)) return 'gone';
  if (choice === 'reject' && /^Rejected pending skills write/i.test(text)) return 'discarded';
  if (choice === 'approve') {
    const approved = /^Approved (\d+) skills write/i.exec(text);
    if (approved && Number(approved[1]) > 0) return 'saved';
    const failures = text
      .split('\n')
      .map((line) => /^\s+[^:\s]+:\s*(.+)$/.exec(line)?.[1]?.trim())
      .filter((line): line is string => Boolean(line));
    if (failures.length) return { failed: failures.join('\n') };
  }
  return { failed: text || 'Hermes gave no reply.' };
}

/**
 * The records of a `/skills pending` reply (hermes_cli/write_approval_commands.py
 * `_fmt_pending_list`): a `Pending skills writes (N):` heading, then `  <id>[ [auto]]  <summary>`
 * per record, oldest first. Null when the reply isn't a pending list (an error, approval off).
 */
export function parsePendingSkillWrites(output: string): PendingSkillWriteLine[] | null {
  const text = output.trim();
  if (/^No pending skills writes\.?$/i.test(text)) return [];
  if (!/^Pending skills writes \(\d+\):/i.test(text)) return null;
  const lines: PendingSkillWriteLine[] = [];
  for (const line of text.split('\n').slice(1)) {
    const match = /^ {2}([0-9a-f]{6,32})( \[auto\])? {2}(.*)$/i.exec(line);
    if (match) lines.push({ pendingId: match[1], background: Boolean(match[2]), summary: match[3].trim() });
  }
  return lines;
}

/**
 * Whether a `/skills pending` reply says the gate is off (tui_gateway/methods_tools.py
 * `_cmd_skills`), which Hermes says only when nothing waits.
 */
export function isSkillApprovalOff(output: string): boolean {
  return /^Skill write approval is off/i.test(output.trim());
}

/** The gate as a bare `/skills approval` reply states it; null for any other reply. */
export function parseSkillApproval(output: string): boolean | null {
  const state = /^skills\.write_approval = (on|off)\b/.exec(output.trim())?.[1];
  return state ? state === 'on' : null;
}

/**
 * The body of a `/skills diff <id>` reply, without its `# Pending skill write <id>: <summary>`
 * heading. Null when Hermes no longer holds the write or the reply isn't a diff.
 */
export function pendingSkillDiff(output: string): string | null {
  const match = /^# Pending skill write [^\n]*\n\n?([\s\S]*)$/.exec(output.replace(/^\s+/, ''));
  return match ? match[1].replace(/\s+$/, '') : null;
}

/** The first skill a Hermes gist names: `'name'` in a single-op gist, `on a, b` in a batch's. */
export function summarySkillName(summary: string): string | null {
  const quoted = /'([^']+)'/.exec(summary);
  if (quoted) return quoted[1];
  const batch = /^batch\([^)]*\) on ([^,\s]+)/.exec(summary);
  return batch ? batch[1] : null;
}

/** The skill a write names, for its card and its saved note. */
export function skillWriteName(write: StagedSkillWrite): string | null {
  const created = write.ops.find((op) => op.action === 'create');
  return created?.name ?? write.ops[0]?.name ?? (write.recovered ? summarySkillName(write.recovered.summary) : null);
}
