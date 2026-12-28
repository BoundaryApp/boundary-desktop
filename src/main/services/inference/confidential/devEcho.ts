/**
 * The echo mode of the pool's dev stand-ins. It records which `[[rc:<tag>]]` tags each request
 * carried, and answers with reply tags of its own, so a test package can see what reached the
 * model and can stop a slowly streamed reply part-way. Nothing but tags, roles and flags is
 * recorded; message text never is.
 *
 * Some tags are never the prompt. `slow` streams the reply slowly, and a test fixture file
 * carries `file-<name>` so a run can see the file reached the model. The rest ask for tool calls:
 *
 * - `write-<n>`: `n` `write_file` calls into the folder the message names with
 *   `[[rc-dir:/opt/projects/<folder>]]`.
 * - `write-here`: one `write_file` call with the relative path `quiet-check.txt`, which Hermes
 *   resolves against the session's folder.
 * - `page-read`: one `mcp__searxng__web_url_read` call for `https://example.com`. The record says
 *   whether the tool was offered, so a run can tell a missing search gate from a skipped read.
 * - `ask`: one `clarify` call with a fixed question and two choices.
 * - `save-skill`: one `skill_manage` call that creates the skill `boundary-test-<prompt tag>`, named
 *   for the same message's prompt tag. A message without one gets the usual tags.
 * - `save-skill-files`: as `save-skill`, with a long `SKILL.md` and one extra file (`echoSkillFiles`).
 * - `read-then-save-skill`: one page read, then, once it is answered, `save-skill-files`' call in the
 *   same turn.
 * - `patch-here`: one `patch` of the line `write-here` wrote, in the same relative file.
 * - `list-roots`: one `mcp__opencode__coding_list_roots` call. The record says whether it was
 *   answered and whether the answer names the scratch folder of the run in the prompt tag's end.
 * - `view-skill`: one `skill_view` call for the skill `boundary-test-<prompt tag less its -v>`. The
 *   record says whether the skill was found, and whether the request already named it.
 *
 * Three more ask for calls that wait on a person, so a run can press Stop while they do:
 *
 * - `open-page`: one `mcp__boundary__open_url` call for `https://stop-<prompt tag>.example.com/`.
 * - `save-file`: one `mcp__boundary__write_file` call that suggests `boundary-stop-<prompt tag>.txt`.
 * - `osascript-1`, `osascript-2`: one or two `terminal` calls in one batch, each an `osascript`
 *   command that only returns text. The commands are fixed here and take nothing from the message.
 *   Hermes asks about both at once only in a `desktop` session. In Boundary's it asks about the
 *   second once the first has ended.
 *
 * Hermes lists most MCP tools behind its `tool_call` tool, so the first two, `list-roots` and the
 * page read of `read-then-save-skill` go through that when the tool itself isn't offered.
 *
 * A turn gets the calls of one directive, the first in that order whose tool the request offers,
 * once per user turn: the reply to their results is the usual tags. `read-then-save-skill` alone
 * makes a second call.
 *
 * `[[rc-chain:<name>,<name>]]` in a channel post makes the replies to it wake other members. The
 * first reply @-mentions the first name, the second reply the second, and `-` mentions nobody.
 * Each of those replies also carries `[[rc:<prompt>-t<place>]]`. A woken member's own prompt has
 * no tag, so the place is 1 plus the user messages after the post.
 */

import { TOOLS_OFF_TURN_CONTEXT } from '../../../../shared/toolsSwitch';

export interface EchoRecord {
  seq: number;
  at: number;
  tools: boolean;
  messages: { role: string; tags: string[] }[];
  /** The last tag of the last user message that has one, other than `slow`. */
  prompt: string | null;
  voiceTurn: boolean;
  voiceSession: boolean;
  /** The Tools switch's off note is in a user message after the last assistant message. */
  toolsOffTurn: boolean;
  /** How many tools the request offered. */
  toolCount: number;
  /** The offered tools' function names, sorted and comma-joined, so two requests' tool sets compare as strings. */
  toolNames: string;
  streamed: number;
  ended: 'running' | 'complete' | 'cancelled';
  /** How many `write_file` calls this request's reply made; 0 for a reply of tags. */
  wrote: number;
  /** How many `mcp__searxng__web_url_read` calls this request's reply made; 0 for a reply of tags. */
  pageReads: number;
  /** The request offered `mcp__searxng__web_url_read`. */
  pageReadOffered: boolean;
  /** How many relative-path `write_file` calls (`write-here`) this request's reply made. */
  wroteHere: number;
  /** How many `clarify` calls this request's reply made. */
  asked: number;
  /** How many `skill_manage` calls (`save-skill`) this request's reply made. */
  skillWrites: number;
  /** How many calls that wait on a person (`open-page`, `save-file`, `osascript-<n>`) this request's reply made. */
  personCalls: number;
  /** How many `patch-here`, `list-roots` and `view-skill` calls this request's reply made. */
  checkCalls: number;
  /** For a `view-skill` turn: the request named the skill before the call, as Hermes's skill list does. */
  skillListed: boolean | null;
  /** For a `view-skill` turn whose call was answered: whether Hermes found the skill. */
  skillFound: boolean | null;
  /** For a `list-roots` turn whose call came back: whether the answer listed the roots. */
  rootsAnswered: boolean | null;
  /** With `rootsAnswered`: whether the answer names the run's scratch folder. */
  rootsNameFolder: boolean | null;
}

/** Whether the reply was tool calls, so it streamed no tags. */
export function answeredWithCalls(record: EchoRecord): boolean {
  return record.wrote > 0 || record.wroteHere > 0 || record.pageReads > 0 || record.asked > 0 || record.skillWrites > 0 || record.personCalls > 0 || record.checkCalls > 0;
}

export interface EchoClock {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Reads the globals at call time, so fake timers installed later still apply. */
export const globalEchoClock: EchoClock = {
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** How many requests the stand-in keeps; a read over more than these can't see them all. */
export const ECHO_RING_SIZE = 50;
const FAST_TAGS = 3;
const SLOW_TAGS = 40;
const SLOW_INTERVAL_MS = 500;
const TAG_PATTERN = /\[\[rc:([a-z0-9-]{1,24})\]\]/g;
const TURN_VOICE_HEADER = '[Boundary writing voice for this message]';
const SESSION_VOICE_HEADER = '[Boundary writing voice]';
/** The reply-tag prefix when the request had no tagged user message. */
const NO_PROMPT = 'none';
/** Tags that direct the stand-in or mark a fixture file, never the prompt. */
const NOT_PROMPT =
  /^(slow|page-read|write-here|patch-here|ask|save-skill|save-skill-files|read-then-save-skill|view-skill|list-roots|file-.*|write-\d+)$/;

/** Whether the tag directs the stand-in or marks a fixture file, so it is never a request's prompt. */
export const isDirectiveTag = (tag: string): boolean => NOT_PROMPT.test(tag) || isPersonTag(tag);
/** Tags whose calls wait on a person. */
const PERSON_TAG = /^(open-page|save-file|osascript-[12])$/;

/** Whether the tag asks for calls that wait on a person, so the turn stays open until one answers. */
export const isPersonTag = (tag: string): boolean => PERSON_TAG.test(tag);
const WRITE_TAG = /^write-(\d{1,2})$/;
const MAX_WRITES = 20;
/** The folder `write-<n>` writes into: a project folder in the stack's container, by name. */
const DIR_PATTERN = /\[\[rc-dir:(\/opt\/projects\/[A-Za-z0-9._-]+)\]\]/;
/** Names are written without an @, so the post itself wakes nobody extra. */
const CHAIN_PATTERN = /\[\[rc-chain:([a-z0-9-]+(?:,[a-z0-9-]+)*)\]\]/;
const CHAIN_NOBODY = '-';
const WRITE_TOOL = 'write_file';
const PAGE_READ_TAG = 'page-read';
const PAGE_READ_TOOL = 'mcp__searxng__web_url_read';
const PAGE_READ_URL = 'https://example.com';
const WRITE_HERE_TAG = 'write-here';
const WRITE_HERE_PATH = 'quiet-check.txt';
const WRITTEN_LINE = 'Written by a Boundary test run.';
const WRITTEN_CONTENT = `${WRITTEN_LINE}\n`;
const ASK_TAG = 'ask';
const ASK_TOOL = 'clarify';
const ASK_QUESTIONS = [{ question: 'Test question', choices: ['One', 'Two'] }];
const SKILL_TAG = 'save-skill';
const SKILL_TOOL = 'skill_manage';
const SKILL_NAME_PREFIX = 'boundary-test-';
const SKILL_FILES_TAG = 'save-skill-files';
const READ_THEN_SKILL_TAG = 'read-then-save-skill';
const VIEW_SKILL_TAG = 'view-skill';
const VIEW_SKILL_TOOL = 'skill_view';
/** Ends the prompt tag of a turn that looks for the skill the rest of the tag names. */
const VIEW_SUFFIX = /-v$/;
const PATCH_HERE_TAG = 'patch-here';
const PATCH_TOOL = 'patch';
const PATCHED_LINE = 'Patched by a test run.';
const LIST_ROOTS_TAG = 'list-roots';
const LIST_ROOTS_TOOL = 'mcp__opencode__coding_list_roots';
/** The folder in the home folder that test runs make their scratch folders in. */
const SCRATCH_ROOT = 'BoundaryTestRuns';

/** What `write-here` and then `patch-here` leave in the session's folder. */
export const ECHO_HERE = { file: WRITE_HERE_PATH, written: WRITTEN_CONTENT, patched: `${PATCHED_LINE}\n` } as const;

/** The skill `save-skill-files` stages for a prompt tag: long enough to scroll its card, with one extra file. */
export function echoSkillFiles(prompt: string): { name: string; skillMd: string; notesPath: string; notes: string } {
  const name = `${SKILL_NAME_PREFIX}${prompt}`;
  const steps = Array.from({ length: 40 }, (_, index) => `${index + 1}. Test step ${index + 1}. There is nothing to do.`);
  return {
    name,
    skillMd: `---\nname: ${name}\ndescription: Made by a test run\n---\n${steps.join('\n')}\n`,
    notesPath: 'references/notes.md',
    notes: 'Notes for a test skill.\nThe run deletes them.\n',
  };
}

const OPEN_PAGE_TAG = 'open-page';
const OPEN_PAGE_TOOL = 'mcp__boundary__open_url';
const SAVE_FILE_TAG = 'save-file';
const SAVE_FILE_TOOL = 'mcp__boundary__write_file';
/** Hermes's wrapper for a tool it lists by name only. */
const DEFERRED_CALL_TOOL = 'tool_call';
const COMMAND_TOOL = 'terminal';
/** Whole commands, never built from a message. Hermes always asks a person about AppleScript with `close` in it. */
const OSASCRIPT_COMMANDS = [
  `osascript -e 'return "close boundary-test-a"'`,
  `osascript -e 'return "close boundary-test-b"'`,
] as const;
const OSASCRIPT_TAGS: Record<string, readonly string[]> = {
  'osascript-1': OSASCRIPT_COMMANDS.slice(0, 1),
  'osascript-2': OSASCRIPT_COMMANDS,
};

let ring: EchoRecord[] = [];
let nextSeq = 1;

interface ParsedMessage {
  role: string;
  text: string;
  tags: string[];
  /** The `rc-dir` folder the message names, if any. */
  dir: string | null;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      const text = (part as { text?: unknown } | null)?.text;
      return typeof text === 'string' ? text : '';
    })
    .join('\n');
}

function parseMessages(body: unknown): ParsedMessage[] {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => {
    const entry = message as { role?: unknown; content?: unknown } | null;
    const text = contentText(entry?.content);
    return {
      role: typeof entry?.role === 'string' ? entry.role : 'unknown',
      text,
      tags: [...text.matchAll(TAG_PATTERN)].map((match) => match[1]),
      dir: DIR_PATTERN.exec(text)?.[1] ?? null,
    };
  });
}

const promptTags = (message: ParsedMessage): string[] => message.tags.filter((tag) => !isDirectiveTag(tag));

/** Where the last user message with a prompt tag is, or -1. */
const promptIndex = (messages: ParsedMessage[]): number =>
  messages.findLastIndex((message) => message.role === 'user' && promptTags(message).length > 0);

function promptOf(messages: ParsedMessage[]): string | null {
  const index = promptIndex(messages);
  return index < 0 ? null : (promptTags(messages[index]).at(-1) ?? null);
}

/** What a reply to a post with an `rc-chain` adds: the next member's @-mention, if any, and the place tag. */
function chainNote(messages: ParsedMessage[], prompt: string | null): string | null {
  const index = promptIndex(messages);
  const names = CHAIN_PATTERN.exec(messages[index]?.text ?? '')?.[1].split(',');
  if (!names) return null;
  const place = 1 + messages.slice(index + 1).filter((message) => message.role === 'user').length;
  const next = names[place - 1] ?? CHAIN_NOBODY;
  return `${next === CHAIN_NOBODY ? '' : `@${next} `}[[rc:${prompt}-t${place}]]`;
}

function toolNamesOf(tools: unknown[]): string {
  return tools
    .map((tool) => {
      const entry = tool as { name?: unknown; function?: { name?: unknown } } | null;
      const name = entry?.function?.name ?? entry?.name;
      return typeof name === 'string' ? name : '';
    })
    .sort()
    .join(',');
}

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** The reply a directive asked for: its calls, and the record field that counts them. */
interface Directed {
  count: 'wrote' | 'wroteHere' | 'pageReads' | 'asked' | 'skillWrites' | 'personCalls' | 'checkCalls';
  calls: ToolCall[];
}

const toolCall = (id: string, name: string, args: unknown): ToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

/** The last user message, when `tool` is offered and no tool result follows the message yet. */
function turnAsking(messages: ParsedMessage[], toolNames: string, tool: string): ParsedMessage | null {
  const lastUser = messages.map((message) => message.role).lastIndexOf('user');
  if (lastUser < 0 || !toolNames.split(',').includes(tool)) return null;
  if (messages.slice(lastUser + 1).some((message) => message.role === 'tool')) return null;
  return messages[lastUser];
}

/** `w01.txt`, `w02.txt`… so a listing sorts them in the order they were written. */
const writtenName = (n: number): string => `w${String(n).padStart(2, '0')}.txt`;

/** The `write_file` calls `write-<n>` and `rc-dir` ask for, each with a short fixed line and no tag. */
function writesOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const turn = turnAsking(messages, toolNames, WRITE_TOOL);
  const count = Number(turn?.tags.map((tag) => WRITE_TAG.exec(tag)).find(Boolean)?.[1] ?? 0);
  const dir = turn?.dir;
  if (!dir || count < 1 || count > MAX_WRITES) return null;
  const calls = Array.from({ length: count }, (_, index) =>
    toolCall(`call_w${index + 1}`, WRITE_TOOL, { path: `${dir}/${writtenName(index + 1)}`, content: WRITTEN_CONTENT }),
  );
  return { count: 'wrote', calls };
}

/**
 * A batch of one create, in the shape Hermes's `skill_manage` takes (skillWriteReview.stack.test.ts).
 * Without a prompt tag there is no name, so no call.
 */
function skillCreate(prompt: string | undefined): unknown {
  if (!prompt) return null;
  const name = `${SKILL_NAME_PREFIX}${prompt}`;
  const content = `---\nname: ${name}\ndescription: Made by a test run\n---\nBody\n`;
  return { action: '', name, operations: [{ action: 'create', name, content }] };
}

/** `save-skill-files`' call: a create and a file, in one batch. */
function skillFilesCreate(prompt: string | undefined): unknown {
  if (!prompt) return null;
  const { name, skillMd, notesPath, notes } = echoSkillFiles(prompt);
  return {
    action: '',
    name,
    operations: [
      { action: 'create', name, content: skillMd },
      { action: 'write_file', name, file_path: notesPath, file_content: notes },
    ],
  };
}

const viewedSkill = (prompt: string): string => `${SKILL_NAME_PREFIX}${prompt.replace(VIEW_SUFFIX, '')}`;

interface SingleCall {
  tag: string;
  tool: string;
  id: string;
  /** The call's arguments from the message's prompt tag; null makes no call. */
  args(prompt: string | undefined): unknown;
  count: Directed['count'];
}

/** The one call of a directive that is a bare tag. */
function singleCallOf(messages: ParsedMessage[], toolNames: string, directive: SingleCall): Directed | null {
  const turn = turnAsking(messages, toolNames, directive.tool);
  if (!turn?.tags.includes(directive.tag)) return null;
  const args = directive.args(promptTags(turn).at(-1));
  return args === null ? null : { count: directive.count, calls: [toolCall(directive.id, directive.tool, args)] };
}

/** In order of precedence, after `write-<n>`. */
const SINGLE_CALLS: SingleCall[] = [
  { tag: WRITE_HERE_TAG, tool: WRITE_TOOL, id: 'call_h1', args: () => ({ path: WRITE_HERE_PATH, content: WRITTEN_CONTENT }), count: 'wroteHere' },
  { tag: PAGE_READ_TAG, tool: PAGE_READ_TOOL, id: 'call_p1', args: () => ({ url: PAGE_READ_URL }), count: 'pageReads' },
  { tag: ASK_TAG, tool: ASK_TOOL, id: 'call_a1', args: () => ({ questions: ASK_QUESTIONS }), count: 'asked' },
  { tag: SKILL_TAG, tool: SKILL_TOOL, id: 'call_s1', args: skillCreate, count: 'skillWrites' },
  { tag: SKILL_FILES_TAG, tool: SKILL_TOOL, id: 'call_s2', args: skillFilesCreate, count: 'skillWrites' },
  {
    tag: PATCH_HERE_TAG,
    tool: PATCH_TOOL,
    id: 'call_e1',
    args: () => ({ path: WRITE_HERE_PATH, old_string: WRITTEN_LINE, new_string: PATCHED_LINE }),
    count: 'checkCalls',
  },
  { tag: VIEW_SKILL_TAG, tool: VIEW_SKILL_TOOL, id: 'call_v1', args: (prompt) => (prompt ? { name: viewedSkill(prompt) } : null), count: 'checkCalls' },
];

/** An MCP tool's one call, through Hermes's `tool_call` when the tool is listed by name only. */
function mcpCallOf(
  messages: ParsedMessage[],
  toolNames: string,
  tag: string,
  tool: string,
  argsFor: (prompt: string) => unknown,
  count: Directed['count'] = 'personCalls',
): Directed | null {
  const direct = turnAsking(messages, toolNames, tool);
  const turn = direct ?? turnAsking(messages, toolNames, DEFERRED_CALL_TOOL);
  const prompt = turn ? promptTags(turn).at(-1) : undefined;
  if (!turn?.tags.includes(tag) || !prompt) return null;
  const args = argsFor(prompt);
  const call = direct
    ? toolCall('call_b1', tool, args)
    : toolCall('call_b1', DEFERRED_CALL_TOOL, { calls: [{ name: tool, arguments: args }] });
  return { count, calls: [call] };
}

/** `read-then-save-skill`'s second call: the skill, once the page read's result is the last message. */
function skillAfterRead(messages: ParsedMessage[], toolNames: string): Directed | null {
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  const turn = messages[lastUser];
  if (!turn?.tags.includes(READ_THEN_SKILL_TAG) || !toolNames.split(',').includes(SKILL_TOOL)) return null;
  const since = messages.slice(lastUser + 1);
  if (since.at(-1)?.role !== 'tool' || since.filter((message) => message.role === 'assistant').length !== 1) return null;
  const args = skillFilesCreate(promptTags(turn).at(-1));
  return args === null ? null : { count: 'skillWrites', calls: [toolCall('call_s3', SKILL_TOOL, args)] };
}

/** The fixed commands of `osascript-1` or `osascript-2`, in one batch. */
function osascriptsOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const tag = turnAsking(messages, toolNames, COMMAND_TOOL)?.tags.find((name) => Object.hasOwn(OSASCRIPT_TAGS, name));
  if (!tag) return null;
  const calls = OSASCRIPT_TAGS[tag].map((command, index) => toolCall(`call_c${index + 1}`, COMMAND_TOOL, { command }));
  return { count: 'personCalls', calls };
}

function directedOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const writes = writesOf(messages, toolNames);
  if (writes) return writes;
  for (const directive of SINGLE_CALLS) {
    const call = singleCallOf(messages, toolNames, directive);
    if (call) return call;
  }
  return (
    mcpCallOf(messages, toolNames, OPEN_PAGE_TAG, OPEN_PAGE_TOOL, (prompt) => ({ url: `https://stop-${prompt}.example.com/` })) ??
    mcpCallOf(messages, toolNames, SAVE_FILE_TAG, SAVE_FILE_TOOL, (prompt) => ({
      suggested_name: `boundary-stop-${prompt}.txt`,
      content: WRITTEN_CONTENT,
    })) ??
    mcpCallOf(messages, toolNames, LIST_ROOTS_TAG, LIST_ROOTS_TOOL, () => ({}), 'checkCalls') ??
    mcpCallOf(messages, toolNames, READ_THEN_SKILL_TAG, PAGE_READ_TOOL, () => ({ url: PAGE_READ_URL }), 'pageReads') ??
    skillAfterRead(messages, toolNames) ??
    osascriptsOf(messages, toolNames)
  );
}

type CheckFlags = Pick<EchoRecord, 'skillListed' | 'skillFound' | 'rootsAnswered' | 'rootsNameFolder'>;

/** What a `view-skill` or `list-roots` turn shows so far, as yes or no. The result's text is only tested. */
function checkFlags(messages: ParsedMessage[]): CheckFlags {
  const none: CheckFlags = { skillListed: null, skillFound: null, rootsAnswered: null, rootsNameFolder: null };
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  const turn = messages[lastUser];
  const prompt = turn ? promptTags(turn).at(-1) : undefined;
  if (!turn || !prompt) return none;
  const result = messages.slice(lastUser + 1).find((message) => message.role === 'tool')?.text;
  if (turn.tags.includes(VIEW_SKILL_TAG)) {
    const name = viewedSkill(prompt);
    const listed = messages.slice(0, lastUser + 1).some((message) => message.text.includes(name));
    const success = result === undefined ? undefined : /"success"\s*:\s*(true|false)/.exec(result)?.[1];
    return { ...none, skillListed: listed, skillFound: success === undefined ? null : success === 'true' };
  }
  if (turn.tags.includes(LIST_ROOTS_TAG) && result !== undefined) {
    // The answer is JSON, and may be JSON inside a string.
    const answered = /\\?"roots\\?"\s*:/.test(result);
    const folder = `${SCRATCH_ROOT}/${prompt.split('-').at(-1)}`;
    return { ...none, rootsAnswered: answered, rootsNameFolder: answered ? result.includes(folder) : null };
  }
  return none;
}

/** The tool calls each recorded request asked for, by seq; only the reply reads them. */
const pendingCalls = new Map<number, Directed>();

/** What each recorded request's chain adds to its reply, by seq; only the reply reads them. */
const pendingNotes = new Map<number, string>();

/** Records one request in the ring and returns the stored record, which a reply keeps updating. */
export function recordEchoRequest(body: unknown, now: number): EchoRecord {
  const messages = parseMessages(body);
  const lastAssistant = messages.map((message) => message.role).lastIndexOf('assistant');
  const rawTools = (body as { tools?: unknown } | null)?.tools;
  const tools = Array.isArray(rawTools) ? rawTools : [];
  const latestTurn = messages.slice(lastAssistant + 1).filter((message) => message.role === 'user');
  const record: EchoRecord = {
    seq: nextSeq,
    at: now,
    tools: tools.length > 0,
    messages: messages.map((message) => ({ role: message.role, tags: message.tags })),
    prompt: promptOf(messages),
    voiceTurn: latestTurn.some((message) => message.text.includes(TURN_VOICE_HEADER)),
    voiceSession: messages.some((message) => message.role === 'system' && message.text.includes(SESSION_VOICE_HEADER)),
    toolsOffTurn: latestTurn.some((message) => message.text.includes(TOOLS_OFF_TURN_CONTEXT)),
    toolCount: tools.length,
    toolNames: toolNamesOf(tools),
    streamed: 0,
    ended: 'running',
    wrote: 0,
    pageReads: 0,
    pageReadOffered: toolNamesOf(tools).split(',').includes(PAGE_READ_TOOL),
    wroteHere: 0,
    asked: 0,
    skillWrites: 0,
    personCalls: 0,
    checkCalls: 0,
    ...checkFlags(messages),
  };
  const directed = directedOf(messages, record.toolNames);
  if (directed) pendingCalls.set(record.seq, directed);
  const note = chainNote(messages, record.prompt);
  if (note) pendingNotes.set(record.seq, note);
  nextSeq += 1;
  ring.push(record);
  if (ring.length > ECHO_RING_SIZE) {
    for (const old of ring.slice(0, -ECHO_RING_SIZE)) {
      pendingCalls.delete(old.seq);
      pendingNotes.delete(old.seq);
    }
    ring = ring.slice(-ECHO_RING_SIZE);
  }
  return record;
}

/** Copies of the recorded requests, oldest first. */
export function echoRecords(): readonly EchoRecord[] {
  return ring.map((record) => ({ ...record, messages: record.messages.map((message) => ({ ...message, tags: [...message.tags] })) }));
}

export function resetEchoForTests(): void {
  ring = [];
  nextSeq = 1;
  pendingCalls.clear();
  pendingNotes.clear();
}

/** Names the tags the request carried, without brackets so the line is not itself a tag. */
function summaryLine(record: EchoRecord): string {
  const parts = record.messages.filter((message) => message.tags.length > 0).map((message) => `${message.role} ${message.tags.join(', ')}`);
  return parts.length > 0 ? parts.join(' · ') : 'no tags';
}

/** Whether the last user message holds the `slow` directive. */
function isSlow(record: EchoRecord): boolean {
  for (let index = record.messages.length - 1; index >= 0; index -= 1) {
    if (record.messages[index].role === 'user') return record.messages[index].tags.includes('slow');
  }
  return false;
}

const USAGE = { prompt_tokens: 1_000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 600 } };

/** One server-sent event of a streamed chat completion. */
const sseChunk = (model: string, choice: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
  `data: ${JSON.stringify({ id: 'dev-echo', object: 'chat.completion.chunk', model, choices: [{ index: 0, ...choice }], ...extra })}\n\n`;

/** A reply of tool calls, streamed or not; it ends at once with finish reason `tool_calls`. */
function toolCallsReply(
  record: EchoRecord,
  calls: ToolCall[],
  stream: boolean,
  model: string,
): Response {
  record.ended = 'complete';
  if (!stream) {
    return Response.json({
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
      usage: USAGE,
    });
  }
  const chunk = (choice: Record<string, unknown>, extra?: Record<string, unknown>): string => sseChunk(model, choice, extra);
  const text =
    chunk({ delta: { role: 'assistant', content: null, tool_calls: calls.map((call, index) => ({ index, ...call })) }, finish_reason: null }) +
    chunk({ delta: {}, finish_reason: 'tool_calls' }, { usage: USAGE }) +
    'data: [DONE]\n\n';
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
}

export function echoReply(
  record: EchoRecord,
  request: { stream?: boolean; model?: string },
  signal: AbortSignal,
  clock: EchoClock,
): Response {
  const directed = pendingCalls.get(record.seq);
  pendingCalls.delete(record.seq);
  const note = pendingNotes.get(record.seq);
  pendingNotes.delete(record.seq);
  if (directed) {
    record[directed.count] = directed.calls.length;
    return toolCallsReply(record, directed.calls, Boolean(request.stream), request.model ?? 'dev');
  }
  const prompt = record.prompt ?? NO_PROMPT;
  const slow = isSlow(record);
  const total = slow ? SLOW_TAGS : FAST_TAGS;
  const tag = (n: number): string => `[[rc:${prompt}-r${n}]]`;
  const summary = note ? `${note}\n${summaryLine(record)}` : summaryLine(record);
  const model = request.model ?? 'dev';

  if (!request.stream) {
    const tags = Array.from({ length: total }, (_, index) => tag(index + 1)).join(' ');
    record.streamed = total;
    record.ended = 'complete';
    return Response.json({
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: `${tags}\n${summary}` }, finish_reason: 'stop' }],
      usage: USAGE,
    });
  }

  const chunk = (choice: Record<string, unknown>, extra?: Record<string, unknown>): string => sseChunk(model, choice, extra);
  const encoder = new TextEncoder();
  let timer: unknown = null;
  let stopped = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    signal.removeEventListener('abort', onAbort);
  };
  const cancel = (): void => {
    if (stopped) return;
    stop();
    record.ended = 'cancelled';
    try {
      streamController?.close();
    } catch {
      // Already closed or cancelled by the reader.
    }
  };
  function onAbort(): void {
    cancel();
  }
  const finish = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    controller.enqueue(encoder.encode(chunk({ delta: { content: `\n${summary}` }, finish_reason: null })));
    controller.enqueue(encoder.encode(chunk({ delta: {}, finish_reason: 'stop' }, { usage: USAGE })));
    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
    record.ended = 'complete';
    stop();
    controller.close();
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (signal.aborted) {
        cancel();
        return;
      }
      signal.addEventListener('abort', onAbort);
      if (!slow) {
        const tags = Array.from({ length: total }, (_, index) => tag(index + 1)).join(' ');
        controller.enqueue(encoder.encode(chunk({ delta: { role: 'assistant', content: tags }, finish_reason: null })));
        record.streamed = total;
        finish(controller);
        return;
      }
      const emit = (n: number): void => {
        timer = null;
        if (stopped) return;
        const first = n === 1;
        controller.enqueue(
          encoder.encode(chunk({ delta: first ? { role: 'assistant', content: tag(n) } : { content: ` ${tag(n)}` }, finish_reason: null })),
        );
        record.streamed = n;
        if (n >= total) finish(controller);
        else timer = clock.setTimeout(() => emit(n + 1), SLOW_INTERVAL_MS);
      };
      emit(1);
    },
    cancel() {
      cancel();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}
