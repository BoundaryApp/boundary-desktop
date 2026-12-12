/**
 * `@file:` references in the composer's text. Hermes expands each one into the turn against the
 * session's working folder (`agent/context_references.py`); Add to chat writes them and the
 * composer shows them as chips (ADR 0078 §6).
 */

/** Characters that make Hermes read a bare value short (`_NEEDS_QUOTING`). */
const NEEDS_QUOTING = /[\s()[\]{}<>"'`]/;

/**
 * On a bare value Hermes reads a trailing `:N` or `:N-M` as a line range and drops trailing
 * `,.;!?` (`_parse_file_reference_value`, `_strip_trailing_punctuation`); a quoted value keeps both.
 */
const READ_DIFFERENTLY_BARE = /:\d+(?:-\d+)?$|[,.;!?]$/;

/**
 * Quotes a path so Hermes reads it back whole. Hermes's own `format_reference_value` quotes for
 * `_NEEDS_QUOTING` only; this also quotes the endings it would read differently.
 */
export function formatReferenceValue(value: string): string {
  if (!NEEDS_QUOTING.test(value) && !READ_DIFFERENTLY_BARE.test(value)) return value;
  for (const quote of ['`', '"', "'"]) {
    if (!value.includes(quote)) return `${quote}${value}${quote}`;
  }
  return value;
}

function fileReference(relPath: string): string {
  return `@file:${formatReferenceValue(relPath)}`;
}

// Hermes's REFERENCE_PATTERN for `file`: not after a word character or slash, then a quoted
// value with an optional `:line` range, or a bare value. Hermes drops a bare value's trailing
// punctuation, so the token and path here leave it out too.
const FILE_REFERENCE = /(?<![\w/])@file:((`[^`\n]+`|"[^"\n]+"|'[^'\n]+')(?::\d+(?:-\d+)?)?|\S+)/g;
const TRAILING_PUNCTUATION = /[,.;!?]+$/;

export interface FileReferenceMatch {
  /** The whole token, `@file:` included. */
  token: string;
  /** The path, unquoted. */
  path: string;
  start: number;
}

export function fileReferencesIn(text: string): FileReferenceMatch[] {
  const out: FileReferenceMatch[] = [];
  for (const match of text.matchAll(FILE_REFERENCE)) {
    const quoted = match[2];
    const start = match.index ?? 0;
    if (quoted) {
      out.push({ token: match[0], path: quoted.slice(1, -1), start });
      continue;
    }
    const bare = (match[1] ?? '').replace(TRAILING_PUNCTUATION, '');
    if (!bare) continue;
    out.push({ token: `@file:${bare}`, path: bare, start });
  }
  return out;
}

/** Adds a reference to the end of `text`, unless the same one is already there. */
export function withFileReference(text: string, relPath: string): string {
  const token = fileReference(relPath);
  if (fileReferencesIn(text).some((ref) => ref.token === token)) return text;
  if (text === '') return `${token} `;
  return /\s$/.test(text) ? `${text}${token} ` : `${text} ${token} `;
}

/** `text` without the reference at `start`, and one space beside it. */
export function withoutFileReference(text: string, ref: FileReferenceMatch): string {
  const before = text.slice(0, ref.start);
  const after = text.slice(ref.start + ref.token.length);
  if (/\s$/.test(before) || before === '') return before + after.replace(/^ /, '');
  return before + after;
}
