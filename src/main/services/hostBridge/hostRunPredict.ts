/**
 * Predicts the paths a `host_run` command writes (host access phase 2, ADR 0077 §2). Boundary
 * keeps the originals of those paths, then runs the command under a profile that allows writes to
 * exactly them. The syntax read is small on purpose: a command the predictor can't read, or one
 * that runs a program it can't model, is a lasting change and is refused in phase 2.
 *
 * Paths are real paths of the parent folder plus the final name, because Seatbelt matches
 * resolved paths: `rm link` deletes the link itself, `echo x > link` modifies its target.
 */
import path from 'node:path';
import { splitCommandLine, type ShellStage } from '../../../shared/shellWords';
import type { WriteOp } from '../../../shared/types/hostBridge';

// Defined in shared types so the renderer can name it; re-exported for the main-process callers.
export type { WriteOp };

export interface PredictedWrite {
  path: string;
  op: WriteOp;
  /** SBPL regex source for temp files the program writes beside the target (BSD `sed -i`). */
  tempPattern?: string;
  /** Set when `ln` makes the path; Linux can't limit a hard link or `ln -f` to one path. */
  link?: 'symbolic' | 'hard';
}

export type LastingReason =
  | 'unreadable'
  | 'network-volume'
  | 'over-copy-cap'
  | 'restore-full'
  | 'startup-item'
  | 'other-user'
  | 'blocked-program'
  | 'denied-path';

export type Prediction =
  | { kind: 'read' }
  | { kind: 'change'; writes: PredictedWrite[] }
  /**
   * `program` names the program for `other-user` and `blocked-program`; `writes` lists every
   * predicted write for `startup-item`, so the card can name them.
   */
  | { kind: 'lasting'; reason: LastingReason; program?: string; writes?: PredictedWrite[] };

export interface PredictFs {
  /** Rejects when the path doesn't exist. */
  realpath(p: string): Promise<string>;
  exists(p: string): Promise<boolean>;
  isDir(p: string): Promise<boolean>;
  /** Absolute paths matching `pattern`, resolved against `cwd`. */
  glob(pattern: string, cwd: string): Promise<string[]>;
}

export interface PredictContext {
  cwd: string;
  home: string;
  denyPaths: readonly string[];
  fs: PredictFs;
}

/** Thrown inside the predictor to stop with a lasting change. */
class Lasting extends Error {
  constructor(
    readonly reason: LastingReason,
    readonly program?: string
  ) {
    super(reason);
  }
}

const UNREADABLE = (): Lasting => new Lasting('unreadable');

/**
 * What `$TMPDIR` reads as. The real folder is made per call, after the prediction; every call may
 * write there, so writes under it are dropped rather than predicted.
 */
const TMPDIR_STAND_IN = '/.host-run-tmpdir';
const inTmpdir = (p: string): boolean => p === TMPDIR_STAND_IN || p.startsWith(`${TMPDIR_STAND_IN}/`);

/** Programs that change files or system state and that the predictor doesn't model. */
const KNOWN_WRITERS = new Set([
  'dd',
  'rsync',
  'git',
  'npm',
  'pip',
  'pip3',
  'brew',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'find',
  'xargs',
  'install',
  'ditto',
  'unzip',
  'tar',
  'curl',
  'open',
  'defaults',
  'launchctl',
  'diskutil',
  'trash',
  // Beyond the plan's list: other programs that write, or run what they are given.
  'chown',
  'chgrp',
  'chflags',
  'truncate',
  'mktemp',
  'zip',
  'gzip',
  'gunzip',
  'sh',
  'bash',
  'zsh',
  'fish',
  'eval',
  'exec',
  'source',
  'env',
  'nohup',
  'nice',
]);

/** Subcommands of a known writer that only read. */
const READ_SUBCOMMANDS: Record<string, readonly string[]> = {
  git: ['log', 'show', 'diff', 'status', 'blame', 'rev-parse', 'ls-files', 'describe', 'shortlog', 'grep'],
  brew: ['list', 'info', 'search', '--prefix', '--version'],
  pip: ['list', 'show', 'freeze'],
  pip3: ['list', 'show', 'freeze'],
  npm: ['ls', 'list', 'view', 'outdated'],
  defaults: ['read', 'read-type', 'domains', 'find'],
  launchctl: ['list', 'print'],
  diskutil: ['list', 'info'],
};

const MODELLED_WRITERS = new Set(['cp', 'mv', 'rm', 'rmdir', 'touch', 'mkdir', 'chmod', 'sed', 'tee', 'ln']);
const VERSION_FLAGS = new Set(['--version', '-v', '-V', '--help', '-h']);
const WRAPPERS = new Set(['time']);
const OTHER_USER = new Set(['sudo', 'su', 'doas']);
/**
 * Programs the profile denies or that act through system services rather than files. They get a
 * card that hands the command back to the person (phase 3); running them is a later phase.
 */
const BLOCKED_PROGRAMS = new Set([
  'osascript',
  'osacompile',
  'shortcuts',
  'automator',
  'security',
  'launchctl',
  'tccutil',
  'diskutil',
  'tmutil',
]);
/** `defaults` verbs that write preferences through `cfprefsd`, which the profile denies. */
const DEFAULTS_WRITES = new Set(['write', 'delete', 'import', 'rename']);
/** Device nodes aren't files to keep or undo; the profile allows the few a shell needs. */
const IGNORED_TARGETS = { has: (abs: string): boolean => abs.startsWith('/dev/') };

const SHELL_STARTUP_FILES = [
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
];

/** Words that start a command line but aren't the program: the real program is behind them. */
const SHELL_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'for',
  'case',
  'esac',
  'in',
  'select',
  'function',
  'builtin',
  'command',
  'time',
  '.',
  '!',
]);

export function startupWritePaths(home: string): { literal: string[]; trees: string[] } {
  return {
    literal: SHELL_STARTUP_FILES.map((name) => path.join(home, name)),
    trees: [
      path.join(home, '.config/fish'),
      path.join(home, '.config/environment.d'),
      path.join(home, 'Library/LaunchAgents'),
      '/Library/LaunchAgents',
      '/Library/LaunchDaemons',
      path.join(home, 'Library/Application Support/com.apple.backgroundtaskmanagementagent'),
    ],
  };
}

/** APFS and Seatbelt compare names without case or Unicode form, so the floor does too. */
const fold = (p: string): string => p.normalize('NFC').toLowerCase();

const within = (p: string, root: string): boolean => {
  const a = fold(p);
  const b = fold(root);
  return a === b || a.startsWith(b.endsWith('/') ? b : `${b}/`);
};

function regexEscape(text: string): string {
  return text.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');
}

/** Flags of a program: letters that take no value, letters that take the next word, and operands. */
function parseFlags(
  args: string[],
  letters: string,
  valueLetters = '',
): { flags: Set<string>; values: Map<string, string>; operands: string[] } {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const operands: string[] = [];
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      i += 1;
      break;
    }
    if (!/^-[^-]/.test(arg) && !/^-$/.test(arg)) {
      operands.push(arg);
      continue;
    }
    if (arg === '-') {
      operands.push(arg);
      continue;
    }
    for (let j = 1; j < arg.length; j += 1) {
      const letter = arg[j];
      if (valueLetters.includes(letter)) {
        const value = j + 1 < arg.length ? arg.slice(j + 1) : args[(i += 1)];
        if (value === undefined) throw UNREADABLE();
        values.set(letter, value);
        break;
      }
      if (!letters.includes(letter)) throw UNREADABLE();
      flags.add(letter);
    }
  }
  operands.push(...args.slice(i));
  return { flags, values, operands };
}

class Predictor {
  readonly writes: PredictedWrite[] = [];
  /** A program that writes ran or a redirect wrote, whether or not it matched anything now. */
  sawWriter = false;

  constructor(private readonly ctx: PredictContext) {}

  private expandTilde(word: string): string {
    if (word === '~') return this.ctx.home;
    if (word.startsWith('~/')) return path.join(this.ctx.home, word.slice(2));
    if (word.startsWith('~')) throw UNREADABLE();
    return word;
  }

  /** `write` operands can't be empty, `.` or `..`, which would name the whole folder. */
  private abs(word: string, write = true): string {
    const last = word.replace(/\/+$/, '').split('/').pop();
    if (word === '' || (write && (last === '.' || last === '..'))) throw UNREADABLE();
    // `$TMPDIR/..` leaves the scratch folder for one the prediction can't name.
    if (inTmpdir(word.replace(/\/+$/, '')) && word.split('/').includes('..')) throw UNREADABLE();
    return path.resolve(this.ctx.cwd, this.expandTilde(word));
  }

  /** Real path of the parent folder (nearest existing ancestor when it's missing) plus the name. */
  private async realParent(abs: string): Promise<string> {
    const name = path.basename(abs);
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    try {
      return path.join(await this.ctx.fs.realpath(parent), name);
    } catch {
      return path.join(await this.realParent(parent), name);
    }
  }

  /** Where a write through `abs` lands: the target of a link, else the parent's real path. */
  private async realFollow(abs: string): Promise<string> {
    if (await this.ctx.fs.exists(abs)) {
      try {
        return await this.ctx.fs.realpath(abs);
      } catch {
        // fall through
      }
    }
    return this.realParent(abs);
  }

  private async expand(word: string, write = true): Promise<string[]> {
    const abs = this.abs(word, write);
    if (!/[*?[]/.test(word) || (await this.ctx.fs.exists(abs))) return [abs];
    return (await this.ctx.fs.glob(abs, this.ctx.cwd)).map((match) => path.resolve(this.ctx.cwd, match));
  }

  private add(write: PredictedWrite): void {
    if (inTmpdir(write.path)) return;
    if (!this.writes.some((seen) => seen.path === write.path && seen.op === write.op)) this.writes.push(write);
  }

  /** A write through a path that follows links (redirects, touch, chmod, tee, cp's destination). */
  private async modifyOrCreate(abs: string, tempPattern?: boolean): Promise<void> {
    if (IGNORED_TARGETS.has(abs)) return;
    const existed = await this.ctx.fs.exists(abs);
    const real = await this.realFollow(abs);
    const write: PredictedWrite = {
      path: real,
      op: existed ? 'modify' : 'create',
    };
    if (tempPattern && existed)
      write.tempPattern = `^${regexEscape(path.dirname(real))}/\\.![0-9]+!${regexEscape(path.basename(real))}$`;
    this.add(write);
  }

  private async remove(abs: string, recursive: boolean): Promise<void> {
    const real = await this.realParent(abs);
    const isDir = await this.ctx.fs.isDir(abs);
    this.add({ path: real, op: recursive && isDir ? 'delete-tree' : 'delete' });
  }

  async stage(stage: ShellStage): Promise<string | null> {
    for (const redirect of stage.redirects) {
      if (redirect.op === '<') continue;
      this.sawWriter = true;
      const abs = this.abs(redirect.target);
      if (IGNORED_TARGETS.has(abs)) continue;
      await this.modifyOrCreate(abs);
    }
    let words = stage.words;
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words = words.slice(1);
    if (!words.length) return null;
    // An option or keyword where the program should be (`time -p rm x`, `! rm x`, `then rm x`).
    while (words.length && WRAPPERS.has(words[0])) words = words.slice(1);
    if (!words.length) throw UNREADABLE();
    if (words[0].startsWith('-') || SHELL_KEYWORDS.has(words[0])) throw UNREADABLE();
    const program = path.basename(words[0]);
    const args = words.slice(1);
    if (OTHER_USER.has(program)) throw new Lasting('other-user', program);
    if (BLOCKED_PROGRAMS.has(program)) throw new Lasting('blocked-program', program);
    if (program === 'defaults') {
      // `-currentHost` comes before the verb: skip it so the write is seen.
      const verb = args[0] === '-currentHost' ? args[1] : args[0];
      if (DEFAULTS_WRITES.has(verb ?? '')) throw new Lasting('blocked-program', `defaults ${verb}`);
    }
    if (MODELLED_WRITERS.has(program)) this.sawWriter = true;
    switch (program) {
      case 'cd':
      case 'pushd':
      case 'popd':
        return 'cd';
      case 'cp':
        await this.cp(args);
        break;
      case 'mv':
        await this.mv(args);
        break;
      case 'rm': {
        const { flags, operands } = parseFlags(args, 'fFrRivdIPx');
        for (const operand of operands) {
          for (const abs of await this.expand(operand)) {
            if (await this.ctx.fs.exists(abs)) await this.remove(abs, flags.has('r') || flags.has('R'));
          }
        }
        break;
      }
      case 'rmdir': {
        const { operands } = parseFlags(args, 'v');
        for (const operand of operands) {
          for (const abs of await this.expand(operand))
            if (await this.ctx.fs.exists(abs)) await this.remove(abs, false);
        }
        break;
      }
      case 'touch': {
        const { flags, operands } = parseFlags(args, 'acmh', 'tdr');
        for (const operand of operands) {
          const abs = this.abs(operand);
          if (flags.has('c') && !(await this.ctx.fs.exists(abs))) continue;
          await this.modifyOrCreate(abs);
        }
        break;
      }
      case 'mkdir':
        await this.mkdir(args);
        break;
      case 'chmod': {
        const { flags, operands } = this.chmodArgs(args);
        if (flags.has('R')) throw UNREADABLE();
        for (const operand of operands) {
          for (const abs of await this.expand(operand))
            if (await this.ctx.fs.exists(abs)) await this.modifyOrCreate(abs);
        }
        break;
      }
      case 'sed':
        await this.sed(args);
        break;
      case 'tee': {
        const { operands } = parseFlags(args, 'ai');
        for (const operand of operands) {
          const abs = this.abs(operand);
          if (!IGNORED_TARGETS.has(abs)) await this.modifyOrCreate(abs);
        }
        break;
      }
      case 'ln':
        await this.ln(args);
        break;
      default:
        this.knownWriter(program, args);
    }
    return null;
  }

  private knownWriter(program: string, args: string[]): void {
    const unreadable = (): never => {
      throw UNREADABLE();
    };
    if (program === 'find') {
      if (args.some((arg) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(arg))) unreadable();
      return;
    }
    if (!KNOWN_WRITERS.has(program)) return;
    if (args.length === 1 && VERSION_FLAGS.has(args[0])) return;
    if (READ_SUBCOMMANDS[program]?.includes(args[0])) return;
    if (program === 'tar' && !/^(-?[A-Za-z]*[xcru]|--(extract|get|create|append|update|delete))/.test(args[0] ?? ''))
      return;
    if (
      program === 'curl' &&
      !args.some(
        (arg) =>
          /^-[A-Za-z]*[oOcD]/.test(arg) || /^--(output|remote-name|create-dirs|dump-header|cookie-jar|trace)/.test(arg),
      )
    )
      return;
    if (program === 'unzip' && args[0] === '-l') return;
    unreadable();
  }

  private chmodArgs(args: string[]): {
    flags: Set<string>;
    operands: string[];
  } {
    const flags = new Set<string>();
    let i = 0;
    for (; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--') {
        i += 1;
        break;
      }
      if (/^-[RhfvHLP]+$/.test(arg)) for (const letter of arg.slice(1)) flags.add(letter);
      else break;
    }
    // The next word is the mode, which can start with `-` (`-x`).
    if (i >= args.length) throw UNREADABLE();
    return { flags, operands: args.slice(i + 1) };
  }

  private async destination(sources: string[], dst: string): Promise<{ dstAbs: string; dstIsDir: boolean }> {
    const dstAbs = this.abs(dst, false);
    const dstIsDir = await this.ctx.fs.isDir(dstAbs);
    if (sources.length > 1 && !dstIsDir) throw UNREADABLE();
    return { dstAbs, dstIsDir };
  }

  private async cp(args: string[]): Promise<void> {
    const { flags, operands } = parseFlags(args, 'RrpaivnfHLPxcT');
    if (operands.length < 2) throw UNREADABLE();
    const recursive = flags.has('R') || flags.has('r') || flags.has('a');
    const dst = operands.at(-1) as string;
    const sourceWords = operands.slice(0, -1);
    const sourceItems = (
      await Promise.all(sourceWords.map(async (word) => (await this.expand(word, false)).map((src) => ({ src, word }))))
    ).flat();
    const sources = sourceItems.map((item) => item.src);
    if (sources.length === 0) return;
    const { dstAbs, dstIsDir } = await this.destination(sources, dst);
    for (const { src, word } of sourceItems) {
      const srcIsDir = await this.ctx.fs.isDir(src);
      // `cp -R src/ dst` copies the contents, which the predictor doesn't follow.
      if (srcIsDir && word.endsWith('/')) throw UNREADABLE();
      const target = dstIsDir ? path.join(dstAbs, path.basename(src)) : dstAbs;
      if (srcIsDir && recursive) {
        if (await this.ctx.fs.exists(target)) this.add({ path: await this.realParent(target), op: 'delete-tree' });
        else this.add({ path: await this.realParent(target), op: 'create-dir' });
      } else if (!srcIsDir) {
        await this.modifyOrCreate(target);
      }
    }
  }

  private async mv(args: string[]): Promise<void> {
    const { operands } = parseFlags(args, 'finv');
    if (operands.length < 2) throw UNREADABLE();
    const sources = (await Promise.all(operands.slice(0, -1).map((word) => this.expand(word)))).flat();
    if (sources.length === 0) return;
    const { dstAbs, dstIsDir } = await this.destination(sources, operands.at(-1) as string);
    for (const src of sources) {
      if (!(await this.ctx.fs.exists(src))) continue;
      const srcIsDir = await this.ctx.fs.isDir(src);
      await this.remove(src, true);
      const target = dstIsDir ? path.join(dstAbs, path.basename(src)) : dstAbs;
      const real = await this.realParent(target);
      const exists = await this.ctx.fs.exists(target);
      this.add({
        path: real,
        op: exists ? 'modify' : srcIsDir ? 'create-dir' : 'create',
      });
    }
  }

  private async mkdir(args: string[]): Promise<void> {
    const { flags, operands } = parseFlags(args, 'pv', 'm');
    for (const operand of operands) {
      const abs = this.abs(operand);
      if (await this.ctx.fs.exists(abs)) continue;
      const missing: string[] = [];
      let cur = abs;
      while (!(await this.ctx.fs.exists(cur)) && path.dirname(cur) !== cur) {
        missing.unshift(cur);
        cur = path.dirname(cur);
      }
      // Without -p mkdir makes only the last level and fails when a parent is missing.
      const made = flags.has('p') ? missing : missing.length === 1 ? missing : [];
      for (const level of made) this.add({ path: await this.realParent(level), op: 'create-dir' });
    }
  }

  private async sed(args: string[]): Promise<void> {
    let inPlace = false;
    let suffix = '';
    const rest: string[] = [];
    let hasScript = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--') {
        rest.push(...args.slice(i + 1));
        break;
      }
      if (arg === '-i') {
        inPlace = true;
        // BSD sed takes the next word as the suffix; only an empty one is clear.
        if (args[i + 1] !== '') throw UNREADABLE();
        i += 1;
      } else if (/^-i./.test(arg)) {
        inPlace = true;
        suffix = arg.slice(2);
      } else if (arg === '-e' || arg === '-f') {
        if (i + 1 >= args.length) throw UNREADABLE();
        hasScript = true;
        i += 1;
      } else if (/^-[nEras]+$/.test(arg)) {
        continue;
      } else if (arg.startsWith('-') && arg !== '-') {
        throw UNREADABLE();
      } else {
        rest.push(arg);
      }
    }
    if (!inPlace) return;
    const files = hasScript ? rest : rest.slice(1);
    for (const file of files) {
      for (const abs of await this.expand(file)) {
        if (!(await this.ctx.fs.exists(abs))) continue;
        await this.modifyOrCreate(abs, true);
        if (suffix) await this.modifyOrCreate(`${abs}${suffix}`);
      }
    }
  }

  private async ln(args: string[]): Promise<void> {
    const { flags, operands } = parseFlags(args, 'sfnvhi');
    if (operands.length === 0) throw UNREADABLE();
    const sources = operands.length === 1 ? operands : operands.slice(0, -1);
    const dstWord = operands.length === 1 ? '.' : (operands.at(-1) as string);
    const { dstAbs, dstIsDir } = await this.destination(sources, dstWord);
    for (const src of sources) {
      const target = dstIsDir ? path.join(dstAbs, path.basename(src)) : dstAbs;
      const exists = await this.ctx.fs.exists(target);
      if (exists && !flags.has('f')) continue;
      this.add({
        path: await this.realParent(target),
        op: exists ? 'modify' : 'create',
        link: flags.has('s') ? 'symbolic' : 'hard',
      });
    }
  }
}

/**
 * Whether a write to `p` lands in the deny lists or on a start-up item. `tree`: the write covers
 * everything under `p` (a folder created, removed or put back whole), so a protected path inside
 * it counts too. Undo uses this as well, for the real path it would write.
 */
export function protectedPathReason(
  p: string,
  tree: boolean,
  ctx: { home: string; denyPaths: readonly string[] }
): 'denied-path' | 'startup-item' | null {
  if (ctx.denyPaths.some((deny) => within(p, deny) || (tree && within(deny, p)))) return 'denied-path';
  const startup = startupWritePaths(ctx.home);
  if (
    startup.literal.some((file) => fold(p) === fold(file) || (tree && within(file, p))) ||
    startup.trees.some((root) => within(p, root) || (tree && within(root, p)))
  ) {
    return 'startup-item';
  }
  return null;
}

/** Checks every predicted path against the deny lists and the start-up item floor. */
async function classify(writes: PredictedWrite[], ctx: PredictContext, fs: PredictFs): Promise<LastingReason | null> {
  let startupHit = false;
  for (const write of writes) {
    const tree = write.op === 'delete-tree' || write.op === 'create-dir';
    const real = write.path;
    // A link in the middle of the path is resolved already; check the name the agent typed as well.
    const forms = [real];
    try {
      forms.push(await fs.realpath(real));
    } catch {
      // The path may not exist yet.
    }
    for (const form of forms) {
      const reason = protectedPathReason(form, tree, ctx);
      if (reason === 'denied-path') return reason;
      if (reason === 'startup-item') startupHit = true;
    }
  }
  return startupHit ? 'startup-item' : null;
}

export async function predictWrites(command: string, ctx: PredictContext): Promise<Prediction> {
  const commands = splitCommandLine(command, { TMPDIR: TMPDIR_STAND_IN });
  if (!commands) return { kind: 'lasting', reason: 'unreadable' };
  const predictor = new Predictor(ctx);
  try {
    let sawCd = false;
    for (const stages of commands) {
      for (const stage of stages) {
        if ((await predictor.stage(stage)) === 'cd') sawCd = true;
      }
    }
    // A later write is relative to a folder the predictor didn't follow into.
    if (sawCd && predictor.sawWriter) return { kind: 'lasting', reason: 'unreadable' };
    if (predictor.writes.length === 0) return { kind: 'read' };
    // Typed paths are checked lexically too, so `~/.zshrc` is caught even when it is a link.
    const reason = await classify(predictor.writes, ctx, ctx.fs);
    if (reason === 'startup-item') return { kind: 'lasting', reason, writes: predictor.writes };
    if (reason) return { kind: 'lasting', reason };
    return { kind: 'change', writes: predictor.writes };
  } catch (error) {
    if (error instanceof Lasting) {
      return error.program === undefined
        ? { kind: 'lasting', reason: error.reason }
        : { kind: 'lasting', reason: error.reason, program: error.program };
    }
    throw error;
  }
}
