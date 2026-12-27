import fs from 'node:fs';
import type { StackFiles, StackLocation } from '../stackHost/types';

/**
 * Read and edit dotenv files in two dialects.
 *
 * The stack dialect (`parseEnv`, `upsertEnvLines`, `readStackEnv`) is for the stack's own
 * `.env` and the other files its compose setup and scripts read. It follows what compose and
 * `source` read from the stack's `.env.example`: an optional `export `, single or double quotes,
 * and an unquoted value's trailing ` # …` comment. A `#` with no whitespace before it is part of
 * the value.
 *
 * The Hermes dialect (`parseHermesEnv`, `upsertHermesEnvLines`, `removeHermesEnvLines`) is for
 * the `.env` in Hermes's home and in each profile, which Hermes reads with python-dotenv's
 * tokenizer (see `parseHermesEnv`).
 */

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

function parseValue(raw: string): string {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const close = value.indexOf(quote, 1);
    if (close > 0) return value.slice(1, close);
  }
  return raw.replace(/\s#.*$/, '').trim();
}

/** `KEY=value` pairs set in dotenv contents. A key set twice keeps its last value. */
export function parseEnv(contents: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/)) {
    const match = ENV_LINE.exec(line);
    if (match) out[match[1]] = parseValue(match[2]);
  }
  return out;
}

/** Parse a dotenv file; `{}` when it is missing or unreadable. */
export function readEnvFile(envPath: string): Record<string, string> {
  try {
    return parseEnv(fs.readFileSync(envPath, 'utf8'));
  } catch {
    return {};
  }
}

/** Split into lines that keep their own line ending, so untouched lines stay byte-for-byte. */
function splitLines(contents: string): string[] {
  return contents === '' ? [] : contents.split(/(?<=\n)/);
}

function lineKey(line: string): string | undefined {
  return ENV_LINE.exec(line.replace(/\r?\n$/, ''))?.[1];
}

/**
 * Set each key to its value. A line that already sets the key (with or without `export`)
 * is rewritten as `KEY=value`; missing keys are appended after the last non-blank line.
 * Values are written as given.
 */
export function upsertEnvLines(contents: string, values: Record<string, string>): string {
  return upsertAssignments(splitLines(contents), values, {
    key: lineKey,
    text: (line) => line,
    rewrite: (line, assignment) => `${assignment}${/\r?\n$/.exec(line)?.[0] ?? ''}`,
    format: (value) => value,
  });
}

/**
 * Rewrite the parts of a dotenv file that set a key in `values`, keep the rest as they are, and
 * append `KEY=value` lines for the keys no part set, straight after the last non-blank line.
 */
function upsertAssignments<T>(
  parts: readonly T[],
  values: Record<string, string>,
  part: {
    key: (part: T) => string | null | undefined;
    text: (part: T) => string;
    rewrite: (part: T, assignment: string) => string;
    format: (value: string) => string;
  }
): string {
  const remaining = new Map(Object.entries(values));
  const out = parts.map((p) => {
    const key = part.key(p);
    if (key === null || key === undefined || !Object.hasOwn(values, key)) return part.text(p);
    remaining.delete(key);
    return part.rewrite(p, `${key}=${part.format(values[key])}`);
  });
  if (remaining.size === 0) return out.join('');
  const head = out.join('').replace(/\s*$/, '');
  const added = [...remaining].map(([key, value]) => `${key}=${part.format(value)}\n`).join('');
  return head ? `${head}\n${added}` : added;
}

/** Drop the lines that set any of the keys (with or without `export`). */
export function removeEnvLines(contents: string, keys: readonly string[]): string {
  const drop = new Set(keys);
  return splitLines(contents)
    .filter((line) => {
      const key = lineKey(line);
      return key === undefined || !drop.has(key);
    })
    .join('');
}

/**
 * Keys the stack's `.env.example` gave a trailing ` # comment` before v0.3.17. Compose drops the
 * comment, but the stack's `env_get` keeps it, so its host scripts (n8n credential sync, corpus)
 * read `NEO4J_USERNAME` as `neo4j   # …`. Its `upgrades/v0.3.17.sh` removes them. Boundary has
 * run upgrade hooks on a local pin move since its v0.3.18 pin, but a stack that moved to v0.3.17
 * before then skipped that hook, and later moves start from v0.3.17 so they don't run it either.
 * The strip covers that stack. It can go once no install can still be on a `.env` that reached
 * v0.3.17 without the hook.
 */
export const STACK_INLINE_COMMENT_KEYS = [
  'LLM_BINDING_API_KEY',
  'NEO4J_URI',
  'NEO4J_USERNAME',
  'NEO4J_PASSWORD',
  'GPTR_MCP_URL',
] as const;

/**
 * Drop an unquoted trailing comment from the lines that set any of the keys, as the stack's
 * v0.3.17 hook does: the comment starts at the first whitespace before a `#`, and a value that
 * would be left empty, or a quoted one, is kept as it is. Other lines stay byte-for-byte.
 */
export function stripInlineEnvComments(contents: string, keys: readonly string[]): string {
  const strip = new Set(keys);
  return splitLines(contents)
    .map((line) => {
      const key = lineKey(line);
      if (key === undefined || !strip.has(key) || !line.startsWith(`${key}=`)) return line;
      const ending = /\r?\n$/.exec(line)?.[0] ?? '';
      const value = line.slice(key.length + 1, line.length - ending.length);
      if (value.startsWith('"') || value.startsWith("'")) return line;
      const comment = /\s#/.exec(value);
      if (!comment) return line;
      const kept = value.slice(0, comment.index).trimEnd();
      return kept ? `${key}=${kept}${ending}` : line;
    })
    .join('');
}

/** Parse a dotenv file in the stack; `{}` when it is missing or unreadable. */
export async function readStackEnv(
  files: StackFiles,
  location: StackLocation,
  relPath: string
): Promise<Record<string, string>> {
  try {
    return parseEnv((await files.readText(location, relPath)) ?? '');
  } catch {
    return {};
  }
}

/**
 * Set keys in a dotenv file in the stack, creating the file and its folder when missing. The
 * file is replaced in one step, and not written when nothing changes. Returns whether it was.
 */
export async function writeStackEnvValues(
  files: StackFiles,
  location: StackLocation,
  relPath: string,
  values: Record<string, string>
): Promise<boolean> {
  const contents = await files.readText(location, relPath);
  const next = upsertEnvLines(contents ?? '', values);
  if (contents !== null && next === contents) return false;
  await files.writeText(location, relPath, next);
  return true;
}

/** One assignment, comment or unreadable stretch of a Hermes `.env`, with the text it came from. */
interface HermesEnvBinding {
  key: string | null;
  /** `null` for a key with no `=`, which Hermes drops. */
  value: string | null;
  /** The exact text, from the whitespace before it through its line ending. */
  original: string;
  /** How much of `original` is the blank lines and indentation before it. */
  lead: number;
}

/**
 * Python's `\s`, which differs from JavaScript's: it takes `\x1c`-`\x1f` and `\x85` and leaves out
 * U+FEFF. `H_BLANK` is the same without line breaks (`[^\S\r\n]`).
 */
const H_SPACE_CHARS = '\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\t\\v\\f';
const H_SPACE = `[${H_SPACE_CHARS}\\r\\n]`;
const H_BLANK = `[${H_SPACE_CHARS}]`;
const sticky = (source: string): RegExp => new RegExp(source, 'y');

// The patterns of python-dotenv's dotenv/parser.py, each anchored where the reader stands.
const H_MULTILINE_WS = sticky(`${H_SPACE}*`);
const H_WS = sticky(`${H_BLANK}*`);
const H_EXPORT = sticky(`(?:export${H_BLANK}+)?`);
const H_SINGLE_QUOTED_KEY = /'([^']+)'/y;
const H_UNQUOTED_KEY = sticky(`([^=#${H_SPACE_CHARS}\\r\\n]+)`);
const H_EQUAL_SIGN = sticky(`(=${H_BLANK}*)`);
const H_SINGLE_QUOTED_VALUE = /'((?:\\[^]|[^'\\])*)'/y;
const H_DOUBLE_QUOTED_VALUE = /"((?:\\[^]|[^"\\])*)"/y;
const H_UNQUOTED_VALUE = /([^\r\n]*)/y;
const H_COMMENT = sticky(`(?:${H_BLANK}*#[^\\r\\n]*)?`);
const H_END_OF_LINE = sticky(`${H_BLANK}*(?:\\r\\n|\\n|\\r|$)`);
const H_REST_OF_LINE = /[^\r\n]*(?:\r|\n|\r\n)?/y;
const H_UNQUOTED_COMMENT = new RegExp(`${H_SPACE}+#.*`);
const H_TRAILING_SPACE = new RegExp(`${H_SPACE}+$`);
const H_DOUBLE_QUOTE_ESCAPE: Record<string, string> = {
  '\\': '\\',
  "'": "'",
  '"': '"',
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};

class HermesEnvSyntaxError extends Error {}

class HermesEnvReader {
  pos = 0;
  constructor(readonly text: string) {}

  read(pattern: RegExp): string[] {
    pattern.lastIndex = this.pos;
    const match = pattern.exec(this.text);
    if (!match) throw new HermesEnvSyntaxError();
    this.pos += match[0].length;
    return match.slice(1);
  }

  peek(): string {
    return this.text.charAt(this.pos);
  }
}

function hermesBinding(reader: HermesEnvReader): HermesEnvBinding {
  const start = reader.pos;
  let lead = 0;
  const binding = (key: string | null, value: string | null): HermesEnvBinding => ({
    key,
    value,
    original: reader.text.slice(start, reader.pos),
    lead,
  });
  try {
    reader.read(H_MULTILINE_WS);
    lead = reader.pos - start;
    if (reader.pos >= reader.text.length) return binding(null, null);
    reader.read(H_EXPORT);
    let key: string | null = null;
    if (reader.peek() === "'") [key] = reader.read(H_SINGLE_QUOTED_KEY);
    else if (reader.peek() !== '#') [key] = reader.read(H_UNQUOTED_KEY);
    reader.read(H_WS);
    let value: string | null = null;
    if (reader.peek() === '=') {
      const [equalSign] = reader.read(H_EQUAL_SIGN);
      // `KEY= # note` is empty with a comment; `KEY=#x` is the value `#x`.
      value = equalSign.length > 1 && reader.peek() === '#' ? '' : hermesValue(reader);
    }
    reader.read(H_COMMENT);
    reader.read(H_END_OF_LINE);
    return binding(key, value);
  } catch (error) {
    if (!(error instanceof HermesEnvSyntaxError)) throw error;
    // Text after a closing quote, an unclosed quote or a line with no key: the rest of the line is skipped.
    reader.read(H_REST_OF_LINE);
    return binding(null, null);
  }
}

function hermesValue(reader: HermesEnvReader): string {
  const char = reader.peek();
  if (char === "'") return reader.read(H_SINGLE_QUOTED_VALUE)[0].replace(/\\([\\'])/g, '$1');
  if (char === '"') {
    return reader.read(H_DOUBLE_QUOTED_VALUE)[0].replace(/\\([\\'"abfnrtv])/g, (_, c: string) => H_DOUBLE_QUOTE_ESCAPE[c]);
  }
  if (char === '' || char === '\n' || char === '\r') return '';
  return reader.read(H_UNQUOTED_VALUE)[0].replace(H_UNQUOTED_COMMENT, '').replace(H_TRAILING_SPACE, '');
}

function hermesBindings(text: string): HermesEnvBinding[] {
  const reader = new HermesEnvReader(text);
  const out: HermesEnvBinding[] = [];
  while (reader.pos < text.length) out.push(hermesBinding(reader));
  return out;
}

/**
 * `KEY=value` pairs as Hermes reads a `.env` in its home or a profile. Hermes's
 * `agent/secret_scope.py` `_parse_env_text` keeps every assignment python-dotenv's
 * `DotEnv(interpolate=False).parse()` yields with a value (python-dotenv 1.2.4 in
 * `nousresearch/hermes-agent:v1.0.0`); this ports that tokenizer. A leading BOM is dropped.
 * `export ` is optional and `#` lines are comments. A key is any run of characters without `=`,
 * `#` or whitespace, or a single-quoted name. Quoted values may span lines: single quotes
 * decode `\'` and `\\`; double quotes decode `\"`, `\'`, `\\`, `\a`, `\b`, `\f`, `\n`, `\r`,
 * `\t` and `\v`. An unquoted value ends at whitespace followed by `#`. A ` # …` comment may
 * follow a quoted value; any other text there drops the assignment. A key with no `=` is
 * dropped, and a key set twice keeps its last value. `${VAR}` stays as written.
 */
export function parseHermesEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { key, value } of hermesBindings(text.replace(/^\uFEFF/, ''))) {
    if (key !== null && value !== null) out[key] = value;
  }
  return out;
}

/** Characters for which Hermes quotes a value: `#`, a quote, or what Python's `str.isspace` takes. */
const H_NEEDS_QUOTES = new RegExp(`[#"'${H_SPACE_CHARS}\\r\\n]`);

/**
 * A value as Hermes's `save_env_value` writes it (`hermes_cli/config.py` `_quote_env_value`): as
 * is unless it holds `#`, a quote or whitespace, else in double quotes with `\` and `"` escaped.
 * `parseHermesEnv` reads either form back as `value`.
 */
export function quoteHermesEnvValue(value: string): string {
  if (value === '' || !H_NEEDS_QUOTES.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The binding's own text with its leading blank lines kept and its indentation dropped. */
function bindingParts(binding: HermesEnvBinding): { before: string; ending: string } {
  const lead = binding.original.slice(0, binding.lead);
  const before = lead.slice(0, Math.max(lead.lastIndexOf('\n'), lead.lastIndexOf('\r')) + 1);
  const ending = /(?:\r\n|\n|\r)$/.exec(binding.original)?.[0] ?? '';
  return { before, ending };
}

/**
 * Set each key in a Hermes `.env`, quoting values as Hermes does. Every assignment of the key
 * (with or without `export`, a value over several lines included) is rewritten as `KEY=value`;
 * missing keys are appended after the last non-blank line. Other text stays byte-for-byte.
 */
export function upsertHermesEnvLines(contents: string, values: Record<string, string>): string {
  return upsertAssignments(hermesBindings(contents), values, {
    key: (binding) => binding.key,
    text: (binding) => binding.original,
    rewrite: (binding, assignment) => {
      const { before, ending } = bindingParts(binding);
      return `${before}${assignment}${ending}`;
    },
    format: quoteHermesEnvValue,
  });
}

/** Drop every assignment of the keys from a Hermes `.env`, a value over several lines included. */
export function removeHermesEnvLines(contents: string, keys: readonly string[]): string {
  const drop = new Set(keys);
  return hermesBindings(contents)
    .map((binding) => (binding.key !== null && drop.has(binding.key) ? bindingParts(binding).before : binding.original))
    .join('');
}

/** Parse a Hermes `.env` in the stack; `{}` when it is missing or unreadable. */
export async function readHermesEnv(
  files: StackFiles,
  location: StackLocation,
  relPath: string
): Promise<Record<string, string>> {
  try {
    return parseHermesEnv((await files.readText(location, relPath)) ?? '');
  } catch {
    return {};
  }
}
