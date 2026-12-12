import type { AgentDraftProposal, SoulDraftProposal } from '../../../shared/types/hermesAgentTypes';

export type DraftKind = 'agent-draft' | 'soul-draft';

interface DraftBlock {
  /** Offsets in the LF-normalized text, from the opening fence's line to the end of the closing one. */
  start: number;
  end: number;
  /** The lines between the fences. */
  lines: string[];
}

const FENCE_OPEN = /^[ \t]*(`{3,})([^`]*)$/;
const DRAFT_KINDS = new Set<string>(['agent-draft', 'soul-draft']);

/**
 * Where a fence of `length` backticks closes on `line`: a line of at least that many backticks
 * alone, or, for a draft block, such a run at the end of its last line (`role: Reads.```), which
 * models write and the first parser took. Returns the text before the run, or null.
 */
function closingFence(line: string, length: number, draft: boolean): string | null {
  const trimmed = line.trim();
  if (trimmed.length >= length && /^`+$/.test(trimmed)) return '';
  if (!draft) return null;
  const glued = /^(.*[^`])(`+)[ \t]*$/.exec(line);
  return glued && glued[2].length >= length ? glued[1] : null;
}

/**
 * The first closed block of `kind` that isn't inside another code block. It opens with three or
 * more backticks and the kind's name as the first word after them, and a run of at least as many
 * backticks closes it, so a soul in a four-backtick block can hold ``` fences (ADR 0075 §5). A
 * draft shown as an example inside another fenced block is skipped. An unclosed block, such as
 * one still streaming, is none.
 */
function findDraftBlock(text: string, kind: DraftKind): DraftBlock | null {
  const lines = text.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineStart = offset;
    offset += lines[i].length + 1;
    const open = FENCE_OPEN.exec(lines[i]);
    if (!open) continue;
    const length = open[1].length;
    const info = open[2].trim().split(/\s+/)[0].toLowerCase();
    const draft = DRAFT_KINDS.has(info);
    for (let j = i + 1; j < lines.length; j += 1) {
      const before = closingFence(lines[j], length, draft);
      offset += lines[j].length + 1;
      if (before === null) continue;
      if (info === kind) {
        const body = lines.slice(i + 1, j);
        if (before.trim()) body.push(before);
        return { start: lineStart, end: Math.min(offset, text.length), lines: body };
      }
      i = j;
      break;
    }
    if (offset > text.length) return null;
  }
  return null;
}

/** Lines without the indentation they all share, as YAML reads a `|` block. */
function dedent(lines: string[]): string[] {
  const indents = lines.filter((line) => line.trim()).map((line) => /^[ \t]*/.exec(line)![0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(cut));
}

/**
 * A block's `key: value` lines and its soul. The soul is everything after the first line that is
 * `soul:` alone, or `soul: |` (YAML style, its shared indentation dropped), without the blank
 * lines around it; key lines after it belong to the soul. `soul: <text>` is a one-line soul.
 */
function readDraftBody(lines: string[]): { fields: Record<string, string>; soul: string | undefined } {
  const fields: Record<string, string> = {};
  const at = lines.findIndex((line) => /^soul:[ \t]*(\|[-+]?)?$/i.test(line.trim()));
  for (const line of at < 0 ? lines : lines.slice(0, at)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    const value = trimmed.slice(colon + 1).trim();
    if (value) fields[key] = value;
  }
  if (at < 0) return { fields, soul: fields.soul };
  let soulLines = lines.slice(at + 1);
  if (lines[at].includes('|')) soulLines = dedent(soulLines);
  while (soulLines.length && !soulLines[0].trim()) soulLines.shift();
  while (soulLines.length && !soulLines[soulLines.length - 1].trim()) soulLines.pop();
  return { fields, soul: soulLines.length ? soulLines.join('\n') : undefined };
}

const normalize = (text: string) => text.replace(/\r\n/g, '\n');

/**
 * Parse a fenced agent-draft block from assistant text.
 * Returns null when no fence is present — never heuristic-guess free prose.
 */
export function parseAgentDraft(text: string): AgentDraftProposal | null {
  const block = findDraftBlock(normalize(text), 'agent-draft');
  if (!block) return null;
  const { fields, soul } = readDraftBody(block.lines);
  const displayName =
    fields.displayname || fields.display_name || fields.name || '';
  const handle =
    (fields.handle || fields.slug || displayName).replace(/^@/, '').trim();
  const role = fields.role || '';
  if (!displayName.trim() || !role.trim()) return null;
  return {
    displayName: displayName.trim(),
    handle: handle || displayName.trim(),
    role: role.trim(),
    ...(soul ? { soul } : {}),
  };
}

/**
 * Parse a fenced soul-draft block: an optional `agent: <handle>` line, then `soul:` and the
 * whole proposed soul (ADR 0075 §6). Null without a block or with an empty soul.
 */
export function parseSoulDraft(text: string): SoulDraftProposal | null {
  const block = findDraftBlock(normalize(text), 'soul-draft');
  if (!block) return null;
  const { fields, soul } = readDraftBody(block.lines);
  if (!soul) return null;
  const handle = (fields.agent ?? '').replace(/^@/, '').trim();
  return { agentHandle: handle || null, soul };
}

const ALL_KINDS: readonly DraftKind[] = ['agent-draft', 'soul-draft'];

/**
 * The text without its agent-draft and soul-draft blocks (or only `kinds`), for showing beside
 * the cards that replace them.
 */
export function stripDraftFences(text: string, kinds: readonly DraftKind[] = ALL_KINDS): string {
  let out = normalize(text);
  for (const kind of kinds) {
    const block = findDraftBlock(out, kind);
    if (block) out = `${out.slice(0, block.start)}${out.slice(block.end)}`;
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** @deprecated Use {@link stripDraftFences}. */
export const stripAgentDraftFence = (text: string): string => stripDraftFences(text);
