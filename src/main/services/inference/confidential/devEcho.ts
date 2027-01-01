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
 * - `write-pages`: four `write_file` calls into that folder, for the files in `ECHO_PAGES`.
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
 * Two are for the writing check, and carry fixed made-up text with patterns it flags (`ECHO_FLAGGED`):
 *
 * - `flagged`: the usual reply with two paragraphs of that text in it.
 * - `flagged-file`: one `write_file` call that puts the first paragraph in a Markdown file in the
 *   `rc-dir` folder.
 *
 * A request to calibrate a test run's writing voice, `/opt/voice/test-voice-<letter>-<run>/`, gets one
 * `write_file` call with a fixed `STYLE.md` (`ECHO_VOICE`). Any other voice gets the usual tags.
 *
 * Seven more play both sides of a coding task, since OpenCode's requests reach the same model:
 *
 * - `code-short`, `code-quiet`, `code-stop`, `code-denied`: one `mcp__opencode__coding_start_task` call
 *   for the folder the message names with `[[rc-code-dir:<folder>]]`, then, once its result holds a task
 *   id, one `mcp__opencode__coding_wait_for_task` call in the same turn. The task's prompt carries the
 *   `shell-` tag below and the prompt tag `oc-<prompt tag>`. `code-denied` is for a folder outside the
 *   coding folders, so its first call is refused and no second one follows.
 * - `shell-short`, `shell-quiet`, `shell-stop`: for a request that offers OpenCode's `shell` tool, one
 *   `shell` call with a fixed `sleep`. `shell-short` streams numbered lines slowly before it.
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
 * Six more call the calendar `setEchoCalendar` named, or offer to set one up. The record keeps a count of
 * the events that came back and flags about them:
 *
 * - `cal-list`, `cal-search`, `cal-add`: one `caldav_get_events`, `caldav_search_events` or
 *   `caldav_create_event` call. `cal-add` waits on a person.
 * - `cal-hidden`, `cal-hidden-id`: ask for the hidden calendar by name, or its event by id.
 * - `cal-offer`: one `mcp__boundary__offer_setup` call for a calendar.
 *
 * `[[rc-steps:<word>,<word>,<word>]]` makes one `propose_plan` call with a fixed three-step plan. Each
 * word becomes `[[rc:step-<word>]]` in its step's detail, which reaches only that step's prompt:
 *
 * - `step-done`: reports the step done.
 * - `step-silent`: ends the turn with no report.
 * - `step-blocked`, `step-failed`: report that on try 1, and done after.
 * - `step-other`: reports the step `setEchoOtherStep` named, which another run holds.
 * - `step-cut`: on try 1, streams for a minute with no report. Reports done after.
 * - `step-tail`: reports done, then streams for a minute.
 * - `step-approval`: `osascript-1`'s command.
 *
 * `step-note` marks a note the user gave. The run, step and try come from the prompt's own mark.
 *
 * `task-hold` and `task-ask` in a board task's body make its worker hold, block and finish on cue
 * (devEchoTasks.ts). They look at the whole history, not the last turn.
 *
 * Hermes lists most MCP tools behind its `tool_call` tool, so the first two, `list-roots`, the page
 * read of `read-then-save-skill`, the coding calls and the calendar calls go through that when the tool itself isn't offered.
 *
 * A turn gets the calls of one directive, the first in that order whose tool the request offers,
 * once per user turn: the reply to their results is the usual tags. Only `read-then-save-skill` and
 * the `code-` tags make a second call.
 *
 * `[[rc-chain:<name>,<name>]]` in a channel post makes the replies to it wake other members. The
 * first reply @-mentions the first name, the second reply the second, and `-` mentions nobody.
 * Each of those replies also carries `[[rc:<prompt>-t<place>]]`. A woken member's own prompt has
 * no tag, so the place is 1 plus the user messages after the post.
 */

import { FINISH_STEP_HERMES_NAME, PROPOSE_PLAN_HERMES_NAME, type StepOutcome } from '../../../../shared/stepPlans';
import { TOOLS_OFF_TURN_CONTEXT } from '../../../../shared/toolsSwitch';
import { resetEchoTasksForTests, taskCallOf } from './devEchoTasks';

/** What a chat's requests show of the plan run in it, read from the whole history each one carries. */
export interface EchoPlan {
  run: string;
  /** Every step prompt sent, oldest first. */
  sends: { step: string; attempt: number; noted: boolean; interrupted: boolean }[];
  /** Boundary refused a report made in the chat. */
  refused: boolean;
}

/** What a calendar call's answer showed. Its text is only tested, never kept. */
export interface EchoCalendarResult {
  events: number;
  error: boolean;
  /** It holds the made-up word of the calendar's own events, or of the hidden one's. */
  word: boolean;
  hidden: boolean;
  /** An error that says something about Boundary. */
  namesBoundary: boolean;
}

/** The calendar the `cal-` tags call, which only a test run's main side knows. */
export interface EchoCalendar {
  /** The Hermes entry's name, such as `calendar-<slug>`. */
  server: string;
  /** `calendar_name` for each call; without it the calendar service uses the first one. */
  calendar?: string;
  from: string;
  to: string;
  word: string;
  /** What `cal-search` looks for; the word when there is none. */
  query?: string;
  add: { summary: string; start: string; end: string; location: string; description: string };
  hidden?: { calendar: string; uid: string; word: string };
}

/** Which test voices a request carried, by letter. A voice that isn't a test run's is never recorded. */
export interface EchoVoices {
  /** `<agent>:<letter>` for each test agent's label in the latest turn, as a channel sends them. */
  members: string[];
  /** The voice whose guide the system messages hold. */
  session: string | null;
  /** The voice the system messages' Drafts line names. */
  drafts: string | null;
}

export interface EchoRecord {
  seq: number;
  at: number;
  tools: boolean;
  messages: { role: string; tags: string[] }[];
  /** The last tag of the last user message that has one, other than `slow`. */
  prompt: string | null;
  voiceTurn: boolean;
  voiceSession: boolean;
  voices: EchoVoices;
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
  /** How many `propose_plan` and `finish_step` calls this request's reply made. */
  planCalls: number;
  /** The plan run whose step prompts the request holds; null in any other chat. */
  plan: EchoPlan | null;
  /** How many coding calls (`code-<task>` in Hermes, `shell-<task>` in OpenCode) this request's reply made. */
  codeCalls: number;
  /** How many board calls (`task-hold`, `task-ask`) this request's reply made. */
  taskCalls: number;
  /** How many `cal-` calls this request's reply made. */
  calendarCalls: number;
  /** What the turn's `cal-` call came back with; null until it has. */
  calendar: EchoCalendarResult | null;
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
  return record.wrote > 0 || record.wroteHere > 0 || record.pageReads > 0 || record.asked > 0 || record.skillWrites > 0 || record.personCalls > 0 || record.checkCalls > 0 || record.planCalls > 0 || record.codeCalls > 0 || record.taskCalls > 0 || record.calendarCalls > 0;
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
/** A minute, so that two runs can both be mid-turn when a test quits the app. */
const LONG_TAGS = 120;
const SLOW_INTERVAL_MS = 500;
const TAG_PATTERN = /\[\[rc:([a-z0-9-]{1,24})\]\]/g;
const TURN_VOICE_HEADER = '[Boundary writing voice for this message]';
const SESSION_VOICE_HEADER = '[Boundary writing voice]';
/** The reply-tag prefix when the request had no tagged user message. */
const NO_PROMPT = 'none';
/** Tags that direct the stand-in or mark a fixture file, never the prompt. */
const NOT_PROMPT =
  /^(slow|page-read|write-here|patch-here|ask|save-skill|save-skill-files|read-then-save-skill|view-skill|list-roots|cal-(?:list|search|add|hidden|hidden-id|offer)|flagged|flagged-file|step-[a-z]+|task-[a-z]+|file-.*|write-\d+|write-pages|code-(?:short|quiet|stop|denied)|shell-(?:short|quiet|stop))$/;

/** Whether the tag directs the stand-in or marks a fixture file, so it is never a request's prompt. */
export const isDirectiveTag = (tag: string): boolean => NOT_PROMPT.test(tag) || isPersonTag(tag);
/** Tags whose calls wait on a person. */
const PERSON_TAG = /^(open-page|save-file|osascript-[12]|cal-add)$/;

/** Whether the tag asks for calls that wait on a person, so the turn stays open until one answers. */
export const isPersonTag = (tag: string): boolean => PERSON_TAG.test(tag);
/** Tags that start a coding task, whose turn stays open until the task ends. */
const CODE_TAG = /^code-(short|quiet|stop|denied)$/;

/** Whether the tag asks Hermes's side for a coding task. */
export const isCodeTag = (tag: string): boolean => CODE_TAG.test(tag);
const WRITE_TAG = /^write-(\d{1,2})$/;
const MAX_WRITES = 20;
const WRITE_PAGES_TAG = 'write-pages';
/** What `write-pages` writes: three pages and a text file, each with one fixed line. */
export const ECHO_PAGES = ['report.html', 'link.html', 'big.html', 'notes.txt'] as const;
/** The folder `write-<n>` and `write-pages` write into: a project folder in the stack's container, by name. */
const DIR_PATTERN = /\[\[rc-dir:(\/opt\/projects\/[A-Za-z0-9._-]+)\]\]/;
/** The folder a `code-` tag starts its task in: an absolute path on this Mac, with no quote, backslash or bracket. */
const CODE_DIR_PATTERN = /\[\[rc-code-dir:(\/[^\]["\\\n]+)\]\]/;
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
const CODE_START_TOOL = 'mcp__opencode__coding_start_task';
const CODE_WAIT_TOOL = 'mcp__opencode__coding_wait_for_task';
/** In `coding_start_task`'s result, which is JSON and may be JSON inside a string. */
const TASK_ID = /\\*"task_id\\*"\s*:\s*\\*"([0-9a-f-]{8,40})\\*"/;
const SHELL_TOOL = 'shell';
/**
 * What each task runs in OpenCode, as whole commands. OpenCode 2.x moves a command to the background
 * after 2 minutes unless the call gives a longer `timeout`, and the task would then end early.
 * `opencode-mcp` ends any task at 10 minutes, so `shell-stop` stays under that.
 */
const SHELL_CALLS: Record<string, { command: string; timeout: number }> = {
  'shell-short': { command: 'sleep 20', timeout: 60_000 },
  'shell-quiet': { command: 'sleep 200', timeout: 300_000 },
  'shell-stop': { command: 'sleep 500', timeout: 590_000 },
};
/** `shell-short`'s lines before its command: about 40 s of text, more than the panel's Output box shows at once. */
const SHORT_LINES = Array.from({ length: 80 }, (_, index) => `Test line ${index + 1}. Nothing to do.\n`);
/** The folder in the home folder that test runs make their scratch folders in. */
const SCRATCH_ROOT = 'BoundaryTestRuns';

/** What `write-here` and then `patch-here` leave in the session's folder. */
export const ECHO_HERE = { file: WRITE_HERE_PATH, written: WRITTEN_CONTENT, patched: `${PATCHED_LINE}\n` } as const;

/** The fixed `STYLE.md` a test voice is calibrated with. Its one exemplar must be among the voice's samples. */
export const ECHO_VOICE = {
  exemplar: 'samples/harbour-1.md',
  description: 'Short plain sentences from a made-up harbour log.',
  never: 'Uses a contraction.',
} as const;
/** What `writingVoiceCalibrationPrompt` asks, for a test run's voice only. */
const CALIBRATE = /Calibrate the writing voice in \/opt\/voice\/(test-voice-[a-z]-[A-Za-z0-9-]+)\/ with the write-in-voice skill\./;
/** How a test voice's guide names itself, since its title is the only part of it that does. */
const GUIDE_TITLE = /^# Voice: test-voice-([a-z])-/m;
const DRAFTS_LINE = /\[Boundary drafts voice\][^\n]*\/opt\/voice\/test-voice-([a-z])-/;
/** The label a channel turn puts before a member's guide, for the two test agents. */
const MEMBER_LABEL = /\[Boundary writing voice for (quiet-check-[ab]): test-voice-([a-z])-[^\]\n]*\]/g;

const FLAGGED_TAG = 'flagged';
const FLAGGED_FILE_TAG = 'flagged-file';
/** Made-up text the writing check flags: three patterns in the first paragraph, two in the second. */
export const ECHO_FLAGGED = {
  first: 'The harbour crew painted the shed on Tuesday. It serves as a testament to patience.',
  second: 'Rain came at noon, so they packed up early. In conclusion, the future looks bright for the shed.',
  file: 'harbour-note.md',
} as const;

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

const STEP_WORDS = ['done', 'silent', 'blocked', 'failed', 'other', 'cut', 'tail', 'approval'] as const;
type StepWord = (typeof STEP_WORDS)[number];
const STEPS_PATTERN = new RegExp(`\\[\\[rc-steps:((?:${STEP_WORDS.join('|')})(?:,(?:${STEP_WORDS.join('|')})){2})\\]\\]`);
const NOTE_TAG = '[[rc:step-note]]';
const PLAN_TITLE = 'Made-up test plan';
const STEP_TITLES = ['First test step', 'Second test step', 'Third test step'];
/** The proposed plan's step titles, and the note a test run gives, for reading what the card shows. */
export const ECHO_PLAN = { titles: STEP_TITLES, note: `Keep it short. ${NOTE_TAG}` };
/** `promptMark`'s line, which ends each step's prompt (planRunTurn.ts). */
const STEP_MARK = /\brun ([a-z0-9]{8}), step (s\d+), try (\d+)/g;
/** How `stepPrompt` starts the line about a step that was cut off. */
const INTERRUPTED = 'This step was interrupted.';
/** Both ways Boundary refuses a report (`report` in planRunSteps.ts). */
const REPORT_REFUSED = /isn't the step in progress|No plan step is running/;

/** The step `step-other` reports. A test run names it here, since no chat holds another run's ids. */
let otherStep: { runId: string; stepId: string } | null = null;
export function setEchoOtherStep(step: { runId: string; stepId: string } | null): void {
  otherStep = step;
}

let calendar: EchoCalendar | null = null;
/** Names the calendar for the `cal-` tags; null ends it. */
export function setEchoCalendar(target: EchoCalendar | null): void {
  calendar = target;
}

let ring: EchoRecord[] = [];
let nextSeq = 1;

interface ParsedMessage {
  role: string;
  text: string;
  tags: string[];
  /** The `rc-dir` folder the message names, if any. */
  dir: string | null;
  /** The `rc-code-dir` folder the message names, if any. */
  codeDir: string | null;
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
      codeDir: CODE_DIR_PATTERN.exec(text)?.[1] ?? null,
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
  count: 'wrote' | 'wroteHere' | 'pageReads' | 'asked' | 'skillWrites' | 'personCalls' | 'checkCalls' | 'planCalls' | 'codeCalls' | 'taskCalls' | 'calendarCalls';
  calls: ToolCall[];
  /** Text streamed slowly before the calls. */
  lead?: readonly string[];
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

/** The names `write-<n>` or `write-pages` asks for; none for a count out of range. */
function namesToWrite(tags: string[]): readonly string[] {
  if (tags.includes(WRITE_PAGES_TAG)) return ECHO_PAGES;
  const count = Number(tags.map((tag) => WRITE_TAG.exec(tag)).find(Boolean)?.[1] ?? 0);
  return count > MAX_WRITES ? [] : Array.from({ length: count }, (_, index) => writtenName(index + 1));
}

/** The `write_file` calls `write-<n>` or `write-pages` and `rc-dir` ask for, each with a short fixed line and no tag. */
function writesOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const turn = turnAsking(messages, toolNames, WRITE_TOOL);
  const names = namesToWrite(turn?.tags ?? []);
  const dir = turn?.dir;
  if (!dir || names.length === 0) return null;
  const calls = names.map((name, index) =>
    toolCall(`call_w${index + 1}`, WRITE_TOOL, {
      path: `${dir}/${name}`,
      content: name.endsWith('.html') ? `<p>${WRITTEN_LINE}</p>\n` : WRITTEN_CONTENT,
    }),
  );
  return { count: 'wrote', calls };
}

/** `flagged-file`'s one call. */
function flaggedFileOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const turn = turnAsking(messages, toolNames, WRITE_TOOL);
  if (!turn?.dir || !turn.tags.includes(FLAGGED_FILE_TAG)) return null;
  const args = { path: `${turn.dir}/${ECHO_FLAGGED.file}`, content: `${ECHO_FLAGGED.first}\n` };
  return { count: 'wrote', calls: [toolCall('call_f1', WRITE_TOOL, args)] };
}

/** The style guide a calibration of a test run's voice asks for. */
function styleGuideOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const voice = CALIBRATE.exec(turnAsking(messages, toolNames, WRITE_TOOL)?.text ?? '')?.[1];
  if (!voice) return null;
  const content = `---\nexemplars: [${ECHO_VOICE.exemplar}]\ncalibrated: test run\n---\n\n# Voice: ${voice}\n\n${ECHO_VOICE.description}\n\n## Never does\n\n- ${ECHO_VOICE.never}\n`;
  return { count: 'wrote', calls: [toolCall('call_y1', WRITE_TOOL, { path: `/opt/voice/${voice}/STYLE.md`, content })] };
}

/** The test voices a request carries. The guides' text is only searched for their names. */
function voicesOf(messages: ParsedMessage[], latestTurn: ParsedMessage[]): EchoVoices {
  const system = messages.filter((message) => message.role === 'system').map((message) => message.text);
  const letter = (pattern: RegExp): string | null => system.map((text) => pattern.exec(text)?.[1]).find(Boolean) ?? null;
  const labels = latestTurn.flatMap((message) => [...message.text.matchAll(MEMBER_LABEL)].map(([, agent, voice]) => `${agent}:${voice}`));
  return { members: [...new Set(labels)].sort(), session: letter(GUIDE_TITLE), drafts: letter(DRAFTS_LINE) };
}

/** What `flagged` adds to the reply, as paragraphs of its own. */
function flaggedNote(messages: ParsedMessage[]): string | null {
  const turn = messages.findLast((message) => message.role === 'user');
  return turn?.tags.includes(FLAGGED_TAG) ? `\n${ECHO_FLAGGED.first}\n\n${ECHO_FLAGGED.second}\n` : null;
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

/** A call to an MCP tool, inside Hermes's `tool_call` unless the tool itself is offered. */
const mcpToolCall = (id: string, tool: string, args: unknown, direct: boolean): ToolCall =>
  direct ? toolCall(id, tool, args) : toolCall(id, DEFERRED_CALL_TOOL, { calls: [{ name: tool, arguments: args }] });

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
  return { count, calls: [mcpToolCall('call_b1', tool, argsFor(prompt), direct !== null)] };
}

/**
 * A `code-` tag's calls: the task's start, then a wait on the id the start answered with. A start
 * that was refused has no id, so the turn ends with the usual tags.
 */
function codingOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  const turn = messages[lastUser];
  const task = turn?.tags.map((tag) => CODE_TAG.exec(tag)).find(Boolean)?.[1];
  const prompt = turn ? promptTags(turn).at(-1) : undefined;
  if (!task || !turn.codeDir || !prompt) return null;
  const offered = toolNames.split(',');
  const callOf = (id: string, tool: string, args: unknown): Directed | null => {
    const direct = offered.includes(tool);
    if (!direct && !offered.includes(DEFERRED_CALL_TOOL)) return null;
    return { count: 'codeCalls', calls: [mcpToolCall(id, tool, args, direct)] };
  };
  const since = messages.slice(lastUser + 1);
  const results = since.filter((message) => message.role === 'tool');
  if (results.length === 0) {
    const shell = task === 'denied' ? '' : `[[rc:shell-${task}]] `;
    return callOf('call_t1', CODE_START_TOOL, { directory: turn.codeDir, prompt: `${shell}[[rc:oc-${prompt}]] Test task from a test run.` });
  }
  const id = results.length === 1 && since.at(-1) === results[0] ? TASK_ID.exec(results[0].text)?.[1] : undefined;
  return id ? callOf('call_t2', CODE_WAIT_TOOL, { task_id: id }) : null;
}

/** OpenCode's side of a coding task: its one command. */
function shellOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const tag = turnAsking(messages, toolNames, SHELL_TOOL)?.tags.find((name) => Object.hasOwn(SHELL_CALLS, name));
  if (!tag) return null;
  return {
    count: 'codeCalls',
    calls: [toolCall('call_o1', SHELL_TOOL, SHELL_CALLS[tag])],
    ...(tag === 'shell-short' ? { lead: SHORT_LINES } : {}),
  };
}

interface StepSend {
  run: string;
  step: string;
  attempt: number;
  word: StepWord | null;
  noted: boolean;
  interrupted: boolean;
}

/**
 * The step prompts in a message. Hermes can join a prompt whose turn was cut off to the one after
 * it, so each mark ends a prompt of its own.
 */
function sendsIn(message: ParsedMessage): StepSend[] {
  if (message.role !== 'user') return [];
  let from = 0;
  return [...message.text.matchAll(STEP_MARK)].map((mark) => {
    const prompt = message.text.slice(from, mark.index);
    from = mark.index + mark[0].length;
    const [, run, step, attempt] = mark;
    const word = STEP_WORDS.find((known) => prompt.includes(`[[rc:step-${known}]]`)) ?? null;
    return { run, step, attempt: Number(attempt), word, noted: prompt.includes(NOTE_TAG), interrupted: prompt.includes(INTERRUPTED) };
  });
}

/** The step the last user message asks for; null when it isn't a step's prompt. */
function askedStep(messages: ParsedMessage[]): { send: StepSend; answered: boolean } | null {
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  const send = lastUser < 0 ? undefined : sendsIn(messages[lastUser]).at(-1);
  return send ? { send, answered: messages.slice(lastUser + 1).some((message) => message.role === 'tool') } : null;
}

function planOf(messages: ParsedMessage[]): EchoPlan | null {
  const sends = messages.flatMap(sendsIn);
  const run = sends.at(-1)?.run;
  if (!run) return null;
  return {
    run,
    sends: sends.filter((send) => send.run === run).map(({ step, attempt, noted, interrupted }) => ({ step, attempt, noted, interrupted })),
    refused: messages.some((message) => message.role === 'tool' && REPORT_REFUSED.test(message.text)),
  };
}

/** One call of the bridge's plan tools, through `tool_call` when the tool is listed by name only. */
function planCall(toolNames: string, tool: string, args: unknown): Directed | null {
  const names = toolNames.split(',');
  if (names.includes(tool)) return { count: 'planCalls', calls: [toolCall('call_l1', tool, args)] };
  if (!names.includes(DEFERRED_CALL_TOOL)) return null;
  return { count: 'planCalls', calls: [toolCall('call_l1', DEFERRED_CALL_TOOL, { calls: [{ name: tool, arguments: args }] })] };
}

/** The `propose_plan` call `rc-steps` asks for, once per message. */
function proposalOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  const words = STEPS_PATTERN.exec(messages[lastUser]?.text ?? '')?.[1].split(',');
  if (!words || messages.slice(lastUser + 1).some((message) => message.role === 'tool')) return null;
  const steps = words.map((word, index) => ({ title: STEP_TITLES[index], detail: `There is nothing to do. [[rc:step-${word}]]` }));
  return planCall(toolNames, PROPOSE_PLAN_HERMES_NAME, { title: PLAN_TITLE, steps });
}

/** The outcome a word reports on a try; null when it makes no report. */
function outcomeOf(word: StepWord, attempt: number): StepOutcome | null {
  if (word === 'silent' || word === 'approval') return null;
  if (attempt > 1) return 'done';
  if (word === 'cut') return null;
  return word === 'blocked' || word === 'failed' ? word : 'done';
}

/** The call a step's prompt asks for: its report, or the command that needs an approval. */
function stepCallOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const asked = askedStep(messages);
  if (!asked?.send.word || asked.answered) return null;
  const { word, attempt, run, step } = asked.send;
  if (word === 'approval') {
    if (!toolNames.split(',').includes(COMMAND_TOOL)) return null;
    return { count: 'personCalls', calls: [toolCall('call_c1', COMMAND_TOOL, { command: OSASCRIPT_COMMANDS[0] })] };
  }
  const outcome = outcomeOf(word, attempt);
  const target = word === 'other' ? otherStep : { runId: run, stepId: step };
  if (!outcome || !target) return null;
  return planCall(toolNames, FINISH_STEP_HERMES_NAME, {
    run_id: target.runId,
    step_id: target.stepId,
    summary: 'Test step reported.',
    outcome,
    ...(outcome === 'blocked' ? { question: 'Test question?' } : {}),
  });
}

/** Whether the reply streams for a minute: a `step-cut`'s first try, or a `step-tail` once it has reported. */
function streamsLong(messages: ParsedMessage[]): boolean {
  const asked = askedStep(messages);
  if (!asked) return false;
  const { word, attempt } = asked.send;
  return (word === 'cut' && attempt === 1) || (word === 'tail' && asked.answered);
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

const OFFER_SETUP_TOOL = 'mcp__boundary__offer_setup';
/** Hermes's name for an MCP tool: every character outside its set becomes an underscore. */
const hermesToolName = (server: string, tool: string): string => `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, '_');

/** The calendar call a `cal-` tag asks for. */
function calendarCallOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const call = (tag: string, tool: string, args: unknown): Directed | null => mcpCallOf(messages, toolNames, tag, tool, () => args, 'calendarCalls');
  const offer = call('cal-offer', OFFER_SETUP_TOOL, { kind: 'calendar' });
  if (offer || !calendar) return offer;
  const { server, from, to, word, query = word, add, hidden } = calendar;
  const within = calendar.calendar === undefined ? {} : { calendar_name: calendar.calendar };
  const on = (tag: string, tool: string, args: unknown) => call(tag, hermesToolName(server, tool), args);
  return (
    on('cal-list', 'caldav_get_events', { start: from, end: to, ...within }) ??
    on('cal-search', 'caldav_search_events', { query, ...within }) ??
    on('cal-add', 'caldav_create_event', { ...add, ...within }) ??
    (hidden
      ? on('cal-hidden', 'caldav_get_events', { start: from, end: to, calendar_name: hidden.calendar }) ??
        on('cal-hidden-id', 'caldav_get_event_by_uid', { uid: hidden.uid })
      : null)
  );
}

/** JSON's quote, which has backslashes when the answer is JSON inside a string. */
const Q = String.raw`\\*"`;
const EVENT_UID = new RegExp(`${Q}uid${Q}\\s*:`, 'g');
const CALL_FAILED = new RegExp(`${Q}error${Q}\\s*:(?!\\s*(?:null|false))|${Q}status${Q}\\s*:\\s*${Q}error|${Q}isError${Q}\\s*:\\s*true`);

function calendarResult(messages: ParsedMessage[]): EchoCalendarResult | null {
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  if (!messages[lastUser]?.tags.some((tag) => tag.startsWith('cal-') && isDirectiveTag(tag))) return null;
  const result = messages.slice(lastUser + 1).find((message) => message.role === 'tool')?.text.toLowerCase();
  if (result === undefined) return null;
  const error = CALL_FAILED.test(result);
  const holds = (word: string | undefined) => word !== undefined && result.includes(word.toLowerCase());
  // The test calendars' own names have Boundary in them.
  const names = [calendar?.hidden?.calendar, calendar?.calendar].filter((name) => name !== undefined);
  const about = names.reduce((text, name) => text.replaceAll(name.toLowerCase(), ''), result);
  return {
    events: error ? 0 : (result.match(EVENT_UID)?.length ?? 0),
    error,
    word: holds(calendar?.word),
    hidden: holds(calendar?.hidden?.word),
    namesBoundary: error && about.includes('boundary'),
  };
}

/** The fixed commands of `osascript-1` or `osascript-2`, in one batch. */
function osascriptsOf(messages: ParsedMessage[], toolNames: string): Directed | null {
  const tag = turnAsking(messages, toolNames, COMMAND_TOOL)?.tags.find((name) => Object.hasOwn(OSASCRIPT_TAGS, name));
  if (!tag) return null;
  const calls = OSASCRIPT_TAGS[tag].map((command, index) => toolCall(`call_c${index + 1}`, COMMAND_TOOL, { command }));
  return { count: 'personCalls', calls };
}

/** Read out while a board task holds: 20 s of text at `SLOW_INTERVAL_MS`. */
const HOLD_LINES = Array.from({ length: SLOW_TAGS }, (_, index) => `Test line ${index + 1}.\n`);

/** The board call of a test task's worker. */
function boardCallOf(messages: ParsedMessage[], toolNames: string, now: number): Directed | null {
  const offered = toolNames.split(',');
  const direct = offered.some((name) => name.startsWith('kanban_'));
  if (!direct && !offered.includes(DEFERRED_CALL_TOOL)) return null;
  const tags = new Set(messages.filter((message) => message.role === 'user').flatMap((message) => message.tags));
  const call = taskCallOf({ prompt: promptOf(messages), tags, now });
  if (!call) return null;
  return { count: 'taskCalls', calls: [mcpToolCall('call_k1', call.tool, call.args, direct)], ...(call.hold ? { lead: HOLD_LINES } : {}) };
}

function directedOf(messages: ParsedMessage[], toolNames: string, now: number): Directed | null {
  const board = boardCallOf(messages, toolNames, now);
  if (board) return board;
  const planned = stepCallOf(messages, toolNames) ?? proposalOf(messages, toolNames);
  if (planned) return planned;
  const writes = writesOf(messages, toolNames) ?? flaggedFileOf(messages, toolNames) ?? styleGuideOf(messages, toolNames);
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
    calendarCallOf(messages, toolNames) ??
    skillAfterRead(messages, toolNames) ??
    osascriptsOf(messages, toolNames) ??
    codingOf(messages, toolNames) ??
    shellOf(messages, toolNames)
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

/** The recorded requests whose reply streams for a minute, by seq; only the reply reads them. */
const pendingLong = new Set<number>();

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
    voices: voicesOf(messages, latestTurn),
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
    planCalls: 0,
    plan: planOf(messages),
    codeCalls: 0,
    taskCalls: 0,
    calendarCalls: 0,
    calendar: calendarResult(messages),
    ...checkFlags(messages),
  };
  const directed = directedOf(messages, record.toolNames, now);
  if (directed) pendingCalls.set(record.seq, directed);
  const note = [chainNote(messages, record.prompt), flaggedNote(messages)].filter((part) => part !== null).join('\n');
  if (note) pendingNotes.set(record.seq, note);
  if (!directed && streamsLong(messages)) pendingLong.add(record.seq);
  nextSeq += 1;
  ring.push(record);
  if (ring.length > ECHO_RING_SIZE) {
    for (const old of ring.slice(0, -ECHO_RING_SIZE)) {
      pendingCalls.delete(old.seq);
      pendingNotes.delete(old.seq);
      pendingLong.delete(old.seq);
    }
    ring = ring.slice(-ECHO_RING_SIZE);
  }
  return record;
}

/** Copies of the recorded requests, oldest first. */
export function echoRecords(): readonly EchoRecord[] {
  return ring.map((record) => ({ ...record, messages: record.messages.map((message) => ({ ...message, tags: [...message.tags] })), plan: structuredClone(record.plan), calendar: structuredClone(record.calendar), voices: { ...record.voices, members: [...record.voices.members] } }));
}

export function resetEchoForTests(): void {
  ring = [];
  nextSeq = 1;
  pendingCalls.clear();
  pendingNotes.clear();
  pendingLong.clear();
  otherStep = null;
  resetEchoTasksForTests();
  calendar = null;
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
  if (directed) record[directed.count] = directed.calls.length;
  const lead = request.stream ? directed?.lead : undefined;
  if (directed && !lead) {
    return toolCallsReply(record, directed.calls, Boolean(request.stream), request.model ?? 'dev');
  }
  const prompt = record.prompt ?? NO_PROMPT;
  const long = pendingLong.delete(record.seq);
  const slow = lead !== undefined || long || isSlow(record);
  const total = lead?.length ?? (long ? LONG_TAGS : slow ? SLOW_TAGS : FAST_TAGS);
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
    const last = directed ? { tool_calls: directed.calls.map((call, index) => ({ index, ...call })) } : { content: `\n${summary}` };
    controller.enqueue(encoder.encode(chunk({ delta: last, finish_reason: null })));
    controller.enqueue(encoder.encode(chunk({ delta: {}, finish_reason: directed ? 'tool_calls' : 'stop' }, { usage: USAGE })));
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
        const content = lead ? lead[n - 1] : first ? tag(n) : ` ${tag(n)}`;
        controller.enqueue(encoder.encode(chunk({ delta: first ? { role: 'assistant', content } : { content }, finish_reason: null })));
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
