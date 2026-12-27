/**
 * Transcript labels for `host_run` (host access spec, "Work in the transcript"): a short line
 * Boundary writes from the parsed command, never text the agent wrote about it.
 *
 * Hermes names MCP tools `mcp__<server>__<tool>` (v0.23.2, `tools/mcp_tool_schema.py`), and the
 * bridge's server key is `boundary`. With tool search on, the call arrives wrapped in `tool_call`
 * as `{ calls: [{ name, arguments }] }` (`tools/tool_search.py`).
 */
import { splitCommandLine as splitStrict, splitWordsLenient } from './shellWords';

export const HOST_RUN_HERMES_NAME = 'mcp__boundary__host_run';

/** The arguments of a `host_run` call, direct or as the only call in a `tool_call`; else null. */
export function hostRunArgsOf(
  name: string,
  args: Record<string, unknown> | null | undefined
): { command: string; cwd?: string } | null {
  if (!args) return null;
  let inner: Record<string, unknown> | null = null;
  if (name === HOST_RUN_HERMES_NAME) inner = args;
  else if (name === 'tool_call' && Array.isArray(args.calls) && args.calls.length === 1) {
    const call = args.calls[0] as { name?: unknown; arguments?: unknown } | null;
    if (call && call.name === HOST_RUN_HERMES_NAME && call.arguments && typeof call.arguments === 'object') {
      inner = call.arguments as Record<string, unknown>;
    }
  }
  if (!inner || typeof inner.command !== 'string') return null;
  return { command: inner.command, ...(typeof inner.cwd === 'string' && inner.cwd ? { cwd: inner.cwd } : {}) };
}

/** The command of a `host_run` call, direct or as the only call in a `tool_call`; else null. */
export function hostRunCommandOf(name: string, args: Record<string, unknown> | null | undefined): string | null {
  return hostRunArgsOf(name, args)?.command ?? null;
}

/** Lenient split for labels: unreadable syntax stays in the words (see `shellWords.ts`). */
export const splitCommandLine = splitWordsLenient;

const MAX_PART = 48;

/** Shortens a path or pattern for a label, with `~` for a home folder. */
function part(text: string): string {
  text = text.replace(/\s+/g, ' ').trim();
  const home = text.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
  return home.length > MAX_PART ? `${home.slice(0, MAX_PART - 1)}…` : home;
}

function program(word: string): string {
  return word.split('/').pop() ?? word;
}

/** Arguments that aren't flags, after the program. */
function operands(args: string[]): string[] {
  return args.filter((arg) => !arg.startsWith('-') && !/^[<>]/.test(arg));
}

/** Operands, leaving out the value of each flag in `valued` (`sed -e SCRIPT`, `touch -t STAMP`). */
function operandsSkipping(args: string[], valued: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (valued.includes(args[i])) i += 1;
    else if (!args[i].startsWith('-') && !/^[<>]/.test(args[i])) out.push(args[i]);
  }
  return out;
}

function valueAfter(args: string[], flag: string): string | null {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

const UNITS: Record<string, [string, string]> = {
  s: ['second', 'seconds'],
  m: ['minute', 'minutes'],
  h: ['hour', 'hours'],
  d: ['day', 'days'],
};

/** `10m` → "last 10 minutes". */
function lastWindow(value: string | null): string | null {
  const match = value?.match(/^(\d+)([smhd])$/);
  if (!match) return null;
  const count = Number(match[1]);
  const [one, many] = UNITS[match[2]];
  return count === 1 ? `last ${one}` : `last ${count} ${many}`;
}

function inFolder(args: string[]): string {
  const target = operands(args)[0];
  return target && target !== '.' ? ` in ${part(target)}` : '';
}

/** A grep-style pattern: the first operand, or the value after -e. */
function pattern(args: string[]): string | null {
  return valueAfter(args, '-e') ?? operands(args)[0] ?? null;
}

/** `-i`, `-i.bak`, `-i ''` and `--in-place` all edit the file itself. */
function isInPlaceFlag(arg: string): boolean {
  return arg === '--in-place' || arg.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(arg);
}

/** "Removed a.txt", or "Removed 2 files" for several; null with nothing named. */
function changeLabel(verb: string, targets: string[]): string | null {
  if (targets.length === 0) return null;
  return targets.length === 1 ? `${verb} ${part(targets[0])}` : `${verb} ${targets.length} files`;
}

/** How labels name the computer: "this Mac" on macOS, "this computer" elsewhere. */
export type HostNoun = 'this Mac' | 'this computer';

export function hostNoun(isMac: boolean): HostNoun {
  return isMac ? 'this Mac' : 'this computer';
}

/** The noun without "this", for "the Mac" and "a busy computer". */
export function machineWord(host: HostNoun): 'Mac' | 'computer' {
  return host === 'this Mac' ? 'Mac' : 'computer';
}

/**
 * The app that shows files, for "Show in …". Linux desktops each ship their own (Files, Dolphin,
 * Thunar), so there it has no name.
 */
export function fileManagerName(os: 'mac' | 'windows' | 'other'): string {
  if (os === 'mac') return 'Finder';
  return os === 'windows' ? 'File Explorer' : 'your file manager';
}

/** What the system calls the place deleted files wait in, after "the". */
export function trashName(isWindows: boolean): 'Recycle Bin' | 'Trash' {
  return isWindows ? 'Recycle Bin' : 'Trash';
}

/** The label for one stage that starts a command, or null when Boundary has no words for it. */
function describeStage(words: string[], host: HostNoun): string | null {
  const [first, ...args] = words;
  switch (program(first)) {
    case 'log': {
      if (args[0] !== 'show' && args[0] !== 'stream') return null;
      const window = lastWindow(valueAfter(args, '--last'));
      return window ? `Read the system log, ${window}` : 'Read the system log';
    }
    case 'ps':
    case 'top':
      return 'Listed running processes';
    case 'pmset':
      return 'Read power settings and history';
    case 'system_profiler':
      return 'Read system information';
    case 'sw_vers':
      return 'Read the macOS version';
    case 'uname':
      return host === 'this Mac' ? 'Read the macOS version' : 'Read the system version';
    case 'uptime':
      return `Checked how long the ${machineWord(host)} has been on`;
    case 'last':
      return 'Read restart and login history';
    case 'df':
      return 'Checked free disk space';
    case 'du':
      return `Measured folder sizes${inFolder(args)}`;
    case 'ls': {
      const target = operands(args)[0];
      return target ? `Listed ${part(target)}` : 'Listed the current folder';
    }
    case 'cat':
    case 'head':
    case 'tail':
    case 'less':
    case 'more':
    case 'plutil': {
      const target = operands(args).at(-1);
      return target ? `Read ${part(target)}` : null;
    }
    case 'stat':
    case 'file':
    case 'xattr': {
      const target = operands(args).at(-1);
      return target ? `Checked ${part(target)}` : null;
    }
    case 'find':
    case 'fd': {
      const name = valueAfter(args, '-name') ?? valueAfter(args, '-iname');
      const named = name ? ` named ${part(name)}` : '';
      const recent = args.some((arg) => /^-(m|c)(time|min)$|^-newer/.test(arg)) ? ' changed recently' : '';
      return `Searched for files${named}${recent}${inFolder(args)}`;
    }
    case 'grep':
    case 'egrep':
    case 'rg': {
      const found = pattern(args);
      return found ? `Searched text for “${part(found)}”` : 'Searched text';
    }
    case 'defaults': {
      const domain = args[0] === 'read' ? args[1] : null;
      return domain ? `Read settings for ${part(domain)}` : null;
    }
    case 'smbutil':
      return 'Checked network shares';
    case 'mount':
      return 'Listed mounted volumes';
    case 'networksetup':
    case 'ifconfig':
    case 'scutil':
      return 'Read network settings';
    case 'csrutil':
      return 'Checked System Integrity Protection';
    case 'brew':
      return args[0] === 'list' ? 'Listed Homebrew packages' : null;
    case 'sed': {
      if (!args.some(isInPlaceFlag)) return null;
      const scripted = args.includes('-e') || args.includes('-f');
      const files = operandsSkipping(args, ['-e', '-f']).filter((arg) => arg !== '');
      const targets = scripted ? files : files.slice(1);
      return changeLabel('Edited', targets);
    }
    case 'rm':
    case 'rmdir':
      return changeLabel('Removed', operands(args));
    case 'touch':
      return changeLabel('Created', operandsSkipping(args, ['-t', '-r', '-d']));
    case 'mkdir':
      return changeLabel('Created', operands(args));
    case 'tee':
      return changeLabel('Edited', operands(args));
    case 'chmod': {
      // `-x` is a mode here, not an option: only these letters are options.
      const positional = args.filter((arg) => !/^-[RfvhHLPEN]+$/.test(arg));
      const targets = positional.slice(1);
      return targets.length ? `Changed permissions of ${targets.length === 1 ? part(targets[0]) : `${targets.length} files`}` : null;
    }
    case 'mv':
    case 'cp': {
      const verb = program(first) === 'mv' ? 'Moved' : 'Copied';
      const paths = operands(args);
      if (paths.length < 2) return null;
      const target = part(paths.at(-1) as string);
      return paths.length === 2 ? `${verb} ${part(paths[0])} to ${target}` : `${verb} ${paths.length - 1} files to ${target}`;
    }
    case 'ln': {
      const paths = operands(args);
      return paths.length === 2 ? `Linked ${part(paths[1])} to ${part(paths[0])}` : null;
    }
    default:
      return null;
  }
}

/** Shell keywords and wrappers to skip to the program that does the work. */
const SKIP = new Set(['time', 'nice', 'command', 'env', 'exec', 'then', 'do']);

function programWords(words: string[]): string[] {
  let i = 0;
  while (i < words.length && (SKIP.has(words[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i += 1;
  return words.slice(i);
}

function namesList(names: string[]): string {
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** A stage with the redirections taken out of its words. */
interface ReadStage {
  words: string[];
  /** The first redirection that writes a file (not `<`, `2>&1` or `/dev/null`). */
  write: { append: boolean; target: string } | null;
}

const WRITE_OPS = new Set(['>', '>>', '2>', '2>>', '&>']);

/** Lenient fallback: `>`, `>>`, `>|`, `2>`, `&>` words, with the target joined or the next word. */
const LOOSE_REDIRECT = /^(&|\d*)(>>|>\||>)(.*)$/;

function looseStage(raw: string[]): ReadStage {
  const words: string[] = [];
  let write: ReadStage['write'] = null;
  for (let i = 0; i < raw.length; i += 1) {
    const match = raw[i].match(LOOSE_REDIRECT);
    if (!match || match[3].startsWith('&')) {
      words.push(raw[i]);
      continue;
    }
    const target = match[3] || raw[(i += 1)] || '';
    if (target && target !== '/dev/null' && !write) write = { append: match[2] === '>>', target };
  }
  return { words: programWords(words), write };
}

/**
 * Commands as stages. Boundary's strict parse reads quoting and redirections properly; syntax it
 * won't read ahead falls back to the lenient split, where redirections are found by shape.
 */
function readStages(command: string): ReadStage[][] {
  const strict = splitStrict(command);
  if (strict) {
    return strict
      .map((stages) =>
        stages.map((stage): ReadStage => {
          const out = stage.redirects.find((r) => WRITE_OPS.has(r.op) && r.target !== '/dev/null');
          return {
            words: programWords(stage.words),
            write: out ? { append: out.op.endsWith('>>'), target: out.target } : null,
          };
        })
      )
      .map((stages) => stages.filter((stage) => stage.words.length > 0 || stage.write))
      .filter((stages) => stages.length > 0);
  }
  // `>|` is a clobbering `>`; the lenient split would read its `|` as a pipe.
  return splitCommandLine(command.replace(/>\|/g, '>'))
    .map((stages) => stages.map(looseStage).filter((stage) => stage.words.length > 0 || stage.write))
    .filter((stages) => stages.length > 0);
}

/**
 * The line main puts right after the exit status of a `host_run` result when the call kept
 * originals and has an Undo. It goes second, not last, so command output can't end with it and
 * a shortened result still has it.
 */
export function hostRunKeptLine(count: number): string {
  return `Kept originals: ${count} ${count === 1 ? 'file' : 'files'}. The user can undo this change.`;
}

const KEPT_LINE = /^Kept originals: \d+ files?\. The user can undo this change\.$/;

/** Whether a `host_run` result says Boundary kept originals: its second line is `hostRunKeptLine`. */
export function hostRunKeptOriginals(result: string): boolean {
  return KEPT_LINE.test(result.split('\n', 2)[1] ?? '');
}

/** The transcript label for a `host_run` command. */
export function hostRunLabel(command: string, host: HostNoun = 'this Mac'): string {
  const commands = readStages(command);
  if (commands.length === 0) return `Ran a command on ${host}`;
  const [stages] = commands;
  const redirected = stages.find((stage) => stage.write);
  const first = stages.find((stage) => stage.words.length > 0)?.words;
  const described = redirected?.write
    ? `${redirected.write.append ? 'Edited' : 'Wrote'} ${part(redirected.write.target)}`
    : first
      ? describeStage(first, host)
      : null;
  let label: string;
  if (described) {
    const filter = redirected?.write
      ? undefined
      : stages.slice(1).find((stage) => stage.words.length > 0 && ['grep', 'egrep', 'rg'].includes(program(stage.words[0])));
    const filtered = filter ? pattern(filter.words.slice(1)) : null;
    label = filtered ? `${described}, filtered for “${part(filtered)}”` : described;
  } else {
    const names = [
      ...new Set(commands.flatMap((cmd) => cmd.filter((stage) => stage.words.length > 0).map((stage) => program(stage.words[0])))),
    ];
    const shown = names.slice(0, 3).map((name) => part(name));
    const listed = names.length > 3 ? `${shown.join(', ')} and ${names.length - 3} more` : namesList(shown);
    return `Ran ${listed} on ${host}`;
  }
  const more = commands.length - 1;
  return more > 0 ? `${label}, and ${more} more command${more === 1 ? '' : 's'}` : label;
}
