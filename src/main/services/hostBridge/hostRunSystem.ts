/**
 * Classifier for the commands `host_run` hands back (`sudo`, `launchctl`, `diskutil`, `tmutil`,
 * `defaults`, `tccutil`): which of them may run after a consequence card. Pure apart from the
 * filesystem and plist reads it is given. Null means "keep today's path".
 *
 * The protected-domain grant rule for `defaults` is not applied here; this only hands back forms
 * that can never run.
 */
import { splitFirstStage } from './hostRunCommand';

export type SystemAction =
  | 'launchctl-bootstrap' | 'launchctl-bootout' | 'launchctl-kickstart' | 'launchctl-enable' | 'launchctl-disable'
  | 'diskutil-mount' | 'diskutil-unmount' | 'diskutil-eject' | 'diskutil-verify'
  | 'tmutil-start' | 'tmutil-stop' | 'tmutil-thin'
  | 'defaults-write' | 'defaults-delete' | 'defaults-rename'
  | 'tccutil-reset'
  | 'sudo';

export interface SystemRun {
  action: SystemAction;
  /** Absolute program path, then its arguments: exactly what runs after sandbox-exec. */
  argv: string[];
  elevated: boolean;
  /** defaults only: grant domain (`NSGlobalDomain`, `currentHost:<d>`), key, value as written. */
  defaults?: { domain: string; key: string | null; value: string | null; wholeDomain: boolean };
  /** launchctl bootstrap only: what the plist starts. */
  plist?: { label: string; program: string[] };
}

export interface SystemRunContext {
  platform: NodeJS.Platform;
  /** Boundary's own bundle id, handed back for defaults. */
  ownBundleId: string;
  fs: {
    realpath(p: string): Promise<string>;
    stat(p: string): Promise<{ uid: number; mode: number; isFile: boolean }>;
    exists(p: string): Promise<boolean>;
  };
  /** `plutil -convert json -o - <path>` parsed; null when unreadable. */
  readPlist(p: string): Promise<Record<string, unknown> | null>;
}

interface SudoRule {
  path: string;
  allows(args: string[]): boolean;
}

const SUDO_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

const DISKUTIL_VERBS: Record<string, SystemAction> = {
  mount: 'diskutil-mount',
  mountDisk: 'diskutil-mount',
  unmount: 'diskutil-unmount',
  unmountDisk: 'diskutil-unmount',
  eject: 'diskutil-eject',
  verifyVolume: 'diskutil-verify',
};
const LAUNCHCTL_VERBS: Record<string, SystemAction> = {
  bootstrap: 'launchctl-bootstrap',
  bootout: 'launchctl-bootout',
  kickstart: 'launchctl-kickstart',
  enable: 'launchctl-enable',
  disable: 'launchctl-disable',
};
const TMUTIL_VERBS: Record<string, SystemAction> = {
  startbackup: 'tmutil-start',
  stopbackup: 'tmutil-stop',
  thinlocalsnapshots: 'tmutil-thin',
};

const verbRule = (path: string, verbs: Record<string, SystemAction>, reads: string[]): SudoRule => ({
  path,
  allows: (args) => args[0] !== undefined && (Object.hasOwn(verbs, args[0]) || reads.includes(args[0])),
});

const FIND_FORBIDDEN = /^-(exec|execdir|ok|okdir|delete|fprint.*|fls)$/;

const SUDO_ALLOW: Readonly<Record<string, SudoRule>> = Object.freeze({
  diskutil: verbRule('/usr/sbin/diskutil', DISKUTIL_VERBS, ['list', 'info']),
  launchctl: verbRule('/bin/launchctl', LAUNCHCTL_VERBS, ['list', 'print']),
  tmutil: verbRule('/usr/bin/tmutil', TMUTIL_VERBS, ['listbackups']),
  tccutil: { path: '/usr/bin/tccutil', allows: (args) => args[0] === 'reset' && args.length >= 2 },
  pmset: { path: '/usr/bin/pmset', allows: () => true },
  scutil: { path: '/usr/sbin/scutil', allows: (args) => args[0] === '--set' || args[0] === '--get' },
  systemsetup: { path: '/usr/sbin/systemsetup', allows: () => true },
  networksetup: { path: '/usr/sbin/networksetup', allows: () => true },
  dscacheutil: { path: '/usr/bin/dscacheutil', allows: (args) => args.length === 1 && args[0] === '-flushcache' },
  lsof: { path: '/usr/sbin/lsof', allows: () => true },
  du: { path: '/usr/bin/du', allows: () => true },
  ls: { path: '/bin/ls', allows: () => true },
  fs_usage: { path: '/usr/bin/fs_usage', allows: () => true },
  find: { path: '/usr/bin/find', allows: (args) => !args.some((a) => FIND_FORBIDDEN.test(a)) },
  rm: { path: '/bin/rm', allows: () => true },
  mv: { path: '/bin/mv', allows: () => true },
  cp: { path: '/bin/cp', allows: () => true },
  mkdir: { path: '/bin/mkdir', allows: () => true },
  chown: { path: '/usr/sbin/chown', allows: () => true },
  chmod: { path: '/bin/chmod', allows: () => true },
  ln: { path: '/bin/ln', allows: () => true },
  touch: { path: '/usr/bin/touch', allows: () => true },
});

/** True when `p` and every folder above it is a root-owned entry nobody else can write. */
async function rootOwnedChain(p: string, ctx: SystemRunContext): Promise<boolean> {
  let current = p;
  for (;;) {
    let st;
    try {
      st = await ctx.fs.stat(current);
    } catch {
      return false;
    }
    if (st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
    if (current === '/') return true;
    const cut = current.lastIndexOf('/');
    current = cut <= 0 ? '/' : current.slice(0, cut);
  }
}

async function classifySudo(args: string[], ctx: SystemRunContext): Promise<SystemRun | null> {
  const [word, ...rest] = args;
  if (!word || word.startsWith('-')) return null;
  const name = word.includes('/') ? word.slice(word.lastIndexOf('/') + 1) : word;
  if (!Object.hasOwn(SUDO_ALLOW, name)) return null;
  const rule = SUDO_ALLOW[name];
  let found: string | null = null;
  if (word.includes('/')) {
    if (!word.startsWith('/')) return null;
    if (await ctx.fs.exists(word)) found = word;
  } else {
    for (const dir of SUDO_PATH) {
      if (await ctx.fs.exists(`${dir}/${word}`)) {
        found = `${dir}/${word}`;
        break;
      }
    }
  }
  if (!found) return null;
  let real: string;
  try {
    real = await ctx.fs.realpath(found);
  } catch {
    return null;
  }
  if (real !== rule.path) return null;
  try {
    if (!(await ctx.fs.stat(real)).isFile) return null;
  } catch {
    return null;
  }
  if (!(await rootOwnedChain(real, ctx))) return null;
  if (!rule.allows(rest)) return null;
  const run: SystemRun = { action: 'sudo', argv: [rule.path, ...rest], elevated: true };
  if (name === 'launchctl' && rest[0] === 'bootstrap') {
    const plist = await readBootstrapPlist(rest.slice(1), ctx);
    if (!plist) return null;
    run.plist = plist;
  }
  return run;
}

/** What `launchctl bootstrap <domain> <plist>` starts, or null when the plist is unreadable or incomplete. */
async function readBootstrapPlist(
  args: string[],
  ctx: SystemRunContext,
): Promise<{ label: string; program: string[] } | null> {
  if (args.length !== 2 || !args[1].startsWith('/')) return null;
  const plist = await ctx.readPlist(args[1]);
  if (!plist) return null;
  const label = plist.Label;
  if (typeof label !== 'string' || !label) return null;
  const pa = plist.ProgramArguments;
  let program: string[] | null = null;
  if (Array.isArray(pa) && pa.length > 0 && pa.every((x) => typeof x === 'string')) program = pa as string[];
  else if (typeof plist.Program === 'string' && plist.Program) program = [plist.Program];
  return program ? { label, program } : null;
}

async function classifyLaunchctl(args: string[], ctx: SystemRunContext): Promise<SystemRun | null> {
  const [verb, ...rest] = args;
  if (!verb || !Object.hasOwn(LAUNCHCTL_VERBS, verb) || rest.length === 0) return null;
  const run: SystemRun = { action: LAUNCHCTL_VERBS[verb], argv: ['/bin/launchctl', ...args], elevated: false };
  if (verb === 'bootstrap') {
    const plist = await readBootstrapPlist(rest, ctx);
    if (!plist) return null;
    run.plist = plist;
  }
  return run;
}

/** Boundary's own bundle id and Electron's, with their helper ids, in any letter case. */
function isOwnDomain(domain: string, ownBundleId: string): boolean {
  const d = domain.toLowerCase();
  return [ownBundleId.toLowerCase(), 'com.github.electron'].some((id) => d === id || d.startsWith(`${id}.`));
}

/**
 * Every spelling of the global domain, lower-cased: `defaults` reads `.GlobalPreferences` and
 * `Apple Global Domain` as the same plist as `NSGlobalDomain`.
 */
const GLOBAL_SPELLINGS = new Set(['-g', '-globaldomain', 'nsglobaldomain', '.globalpreferences', 'apple global domain']);

/**
 * Whether sudo runs go through the password dialog. Checked on a real Mac on 2026-12-19: root
 * stays inside the profile, the dialog asks every time, and a password typed into the dialog after
 * a Stop runs nothing. Set it back to false to hand `sudo` back again; the agent's text follows it.
 */
export const ELEVATED_RUNS_CHECKED = true;

function classifyDefaults(args: string[], ctx: SystemRunContext): SystemRun | null {
  let words = args;
  let currentHost = false;
  if (words[0] === '-currentHost') {
    currentHost = true;
    words = words.slice(1);
  }
  const [verb, domainWord, ...rest] = words;
  if (verb !== 'write' && verb !== 'delete' && verb !== 'rename') return null;
  if (!domainWord) return null;
  let domain: string;
  if (GLOBAL_SPELLINGS.has(domainWord.toLowerCase())) domain = 'NSGlobalDomain';
  else {
    if (domainWord.startsWith('-') || domainWord.startsWith('~') || domainWord.includes('/') || domainWord.endsWith('.plist')) return null;
    if (isOwnDomain(domainWord, ctx.ownBundleId)) return null;
    domain = domainWord;
  }
  const grant = currentHost ? `currentHost:${domain}` : domain;
  const argv = ['/usr/bin/defaults', ...args];
  if (verb === 'write') {
    if (rest.length < 2) return null;
    return {
      action: 'defaults-write',
      argv,
      elevated: false,
      defaults: { domain: grant, key: rest[0], value: rest.slice(1).join(' '), wholeDomain: false },
    };
  }
  if (verb === 'delete') {
    if (rest.length > 1) return null;
    return {
      action: 'defaults-delete',
      argv,
      elevated: false,
      defaults: { domain: grant, key: rest[0] ?? null, value: null, wholeDomain: rest.length === 0 },
    };
  }
  if (rest.length !== 2) return null;
  return {
    action: 'defaults-rename',
    argv,
    elevated: false,
    defaults: { domain: grant, key: rest[0], value: rest[1], wholeDomain: false },
  };
}

export async function classifySystemRun(command: string, ctx: SystemRunContext): Promise<SystemRun | null> {
  if (ctx.platform !== 'darwin') return null;
  const split = splitFirstStage(command.trim());
  if (!split || split.rest !== null) return null;
  const [program, ...args] = split.words;
  switch (program) {
    case 'sudo':
      return classifySudo(args, ctx);
    case 'launchctl':
    case '/bin/launchctl':
      return classifyLaunchctl(args, ctx);
    case 'diskutil':
    case '/usr/sbin/diskutil':
      return args[0] && Object.hasOwn(DISKUTIL_VERBS, args[0])
        ? { action: DISKUTIL_VERBS[args[0]], argv: ['/usr/sbin/diskutil', ...args], elevated: false }
        : null;
    case 'tmutil':
    case '/usr/bin/tmutil':
      return args[0] && Object.hasOwn(TMUTIL_VERBS, args[0])
        ? { action: TMUTIL_VERBS[args[0]], argv: ['/usr/bin/tmutil', ...args], elevated: false }
        : null;
    case 'tccutil':
    case '/usr/bin/tccutil':
      return args[0] === 'reset' && args.length >= 2 && args.length <= 3
        ? { action: 'tccutil-reset', argv: ['/usr/bin/tccutil', ...args], elevated: false }
        : null;
    case 'defaults':
    case '/usr/bin/defaults':
      return classifyDefaults(args, ctx);
    default:
      return null;
  }
}
