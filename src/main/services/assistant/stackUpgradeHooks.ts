import type { RunScriptOptions } from '../stackHost/types';
import { SCRIPT_TIMED_OUT } from '../stackHost/localScript';
import { parseJsonObjectLine, parseNeedsUser, parseNotices, parseSetupStep, strings } from '../stackHost/jsonLine';
import { textOr } from '../../../shared/utils/coerce';
import type { LocalStackUpgradeResult, StackUpgradeMessage, StackUpgradeNeed } from '../../../shared/types/assistantStack';
import { errorText } from '../../../shared/utils/errorText';

/**
 * The stack's upgrade hooks (`scripts/upgrade.sh`, from stack v0.3.15) for a pin move on this
 * computer. `install.sh` runs them on a stack host reached over SSH; here Boundary runs
 * `upgrade.sh --no-start --json` after setup.sh and starts the stack itself. Without
 * `--no-start` upgrade.sh would start the stack through `scripts/up.sh`, which runs the stack's
 * own preparation (profile sync, `vault.sh pre-up`, the n8n key check) that Boundary does its
 * own way. The hooks' `rebuild` and `reload_hermes` requests are covered by Boundary's first
 * start after a pin move: `compose build` (needsImageBuild) and HERMES_BOOTSTRAP_FORCE=1.
 */

/**
 * The release each ref Boundary has pinned points at, for a provision marker written before it
 * recorded `projectVersion`. From the history of SOVEREIGN_AGENT_STACK_REF.
 */
const PINNED_REF_VERSIONS: Readonly<Record<string, string>> = {
  '0ac1ae8ac3a9b0175211030e6512816b79708bf1': 'v0.3.26',
  ff3c98a0e67e3929d814884a578ee11f4e1d0a5c: 'v0.3.25',
  '015b2365ea05dc8b74b26b17f6074d04858a030b': 'v0.3.24',
  '70cec759c73ad3181b25b21ecfb6cdfe3d025d1d': 'v0.3.23',
  '81008507f41fe48a29f6c1d579451055b782e816': 'v0.3.22',
  '3690a8a845230cbd64d184af0a9842663f7fec8e': 'v0.3.21',
  d7a224a1236c2460e5fedb5cbb912face5179655: 'v0.3.20',
  '8083b10542bea08f91f222075953e3702b1f9640': 'v0.3.19',
  b7149f467c8f1b983883c37a5018010a1a2c5b1c: 'v0.3.18',
  '3e11babf21f65ccff18d4f3dbaf72a4697a2da8f': 'v0.3.17',
  '1e50da5658ad0d529f0e39fefe51b23a73e02c75': 'v0.3.16',
  b54ee111037deb1f243fea0a390da06a578db56c: 'v0.3.15',
  '4b726a5ea01f2d31d759dcb3916dc07a384e767d': 'v0.3.14',
  '24416897daea07c3a016085dae74b0e007e17cbd': 'v0.3.13',
  bce2f7cbfa45e8ec686ad7aa21b4de67064a0035: 'v0.3.11',
  '0ddf7b81d81928465e56bcc4dcc41d41853df25a': 'v0.3.10',
  '5d59e522a77c3216144e0a159649df21eff326b3': 'v0.3.8',
  '23a9dcc2bdc2964d141172d6c5ede68ba1a1fc99': 'v0.3.7',
  ad7717d60fa297cc34a94f6bbf4d07f50934ff9e: 'v0.3.6',
  '0c34fd2d8179951f3b910990d6304ab54f737723': 'v0.3.4',
  '10a6f6ee4630d1a880075cf7589283595962be1a': 'v0.3.3',
  '3559c4d858eea3f9ae454b88069352a163efb30e': 'v0.3.1',
  '0fd3bef18decb3829a000c3b9e7001a268b561eb': 'v0.3.0',
  d094bdf00ef9a464d771a52f909e11667f155dd9: 'v0.2.0',
};

/** The release a pinned ref points at, or null for a ref Boundary never pinned. */
export function stackVersionForRef(ref: string): string | null {
  return PINNED_REF_VERSIONS[ref] ?? null;
}

/** `upgrade.sh`'s `done` line. */
export interface StackUpgradeDone {
  from: string;
  to: string;
  /** The hooks that ran, in order, e.g. `v0.3.18`. */
  hooks: string[];
  needsUser: StackUpgradeNeed[];
  notices: StackUpgradeMessage[];
}

type UpgradeLine =
  | { phase: 'setup'; step: string; status: 'running' | 'done'; target: string | null }
  | { phase: 'done'; result: StackUpgradeDone }
  | { phase: 'error'; reason: string; message: string; step: string | null; logTail: string[] };


/** One line of `upgrade.sh --json` (stack v0.3.18), or null for anything else. */
export function parseUpgradeLine(line: string): UpgradeLine | null {
  const raw = parseJsonObjectLine(line);
  if (!raw) return null;
  const setup = parseSetupStep(raw);
  if (setup) return { phase: 'setup', ...setup, target: textOr(raw.target, null) };
  if (raw.phase === 'done' && typeof raw.from === 'string' && typeof raw.to === 'string') {
    return {
      phase: 'done',
      result: {
        from: raw.from,
        to: raw.to,
        hooks: strings(raw.hooks),
        needsUser: parseNeedsUser(raw.needs_user),
        notices: parseNotices(raw.notices),
      },
    };
  }
  if (raw.phase === 'error') {
    return {
      phase: 'error',
      reason: textOr(raw.error, 'command_failed'),
      message: textOr(raw.message, 'The agent stack’s upgrade steps failed.'),
      step: textOr(raw.step, null),
      logTail: strings(raw.logTail),
    };
  }
  return null;
}

/** `upgrade.sh` failed: its `error` line, or the exit when it printed none. */
export class StackUpgradeError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly logTail: string[]
  ) {
    super(message);
    this.name = 'StackUpgradeError';
  }
}

/** Pg_dump of Twenty and the n8n volume copy can take minutes on a large install. */
const STACK_UPGRADE_TIMEOUT_MS = 30 * 60_000;

export interface RunStackUpgradeOptions {
  from: string;
  to: string;
  /** `StackCommands.runScript` for the stack folder. */
  runScript: (script: string, args: string[], options: RunScriptOptions) => Promise<number>;
  /** From `StackCommands.scriptEnv`, so the hooks' own compose calls reach Boundary's project. */
  env: NodeJS.ProcessEnv;
  onProgress?: (message: string) => void;
  timeoutMs?: number;
}

/** Runs `scripts/upgrade.sh --from F --to T --no-start --json` and resolves with its `done` line. */
export async function runStackUpgradeHooks(options: RunStackUpgradeOptions): Promise<StackUpgradeDone> {
  const timeoutMs = options.timeoutMs ?? STACK_UPGRADE_TIMEOUT_MS;
  const timeoutLine = `upgrade.sh timed out after ${Math.round(timeoutMs / 60_000)} minutes`;
  let done: StackUpgradeDone | null = null;
  let failure: Extract<UpgradeLine, { phase: 'error' }> | null = null;
  const stderr: string[] = [];
  const code = await options.runScript(
    'scripts/upgrade.sh',
    ['--from', options.from, '--to', options.to, '--no-start', '--json'],
    {
      env: options.env,
      timeoutMs,
      timeoutLine,
      onStdout: (line) => {
        const parsed = parseUpgradeLine(line);
        if (!parsed) return;
        if (parsed.phase === 'setup' && parsed.step === 'hook' && parsed.status === 'running' && parsed.target) {
          options.onProgress?.(`Running the agent stack’s ${parsed.target} upgrade steps…`);
        } else if (parsed.phase === 'done') {
          done = parsed.result;
        } else if (parsed.phase === 'error') {
          failure = parsed;
        }
      },
      onStderr: (line) => {
        stderr.push(line);
        if (stderr.length > 20) stderr.shift();
      },
    }
  );
  // Assigned in the callbacks above, which TypeScript can't follow.
  const error = failure as Extract<UpgradeLine, { phase: 'error' }> | null;
  if (error) throw new StackUpgradeError(error.message, error.reason, error.logTail);
  if (code === SCRIPT_TIMED_OUT) throw new StackUpgradeError(timeoutLine, 'timed_out', stderr);
  if (code !== 0 || !done) {
    const tail = stderr.at(-1);
    throw new StackUpgradeError(
      `upgrade.sh exited with code ${code}${tail ? `: ${tail}` : ''}`,
      'command_failed',
      stderr
    );
  }
  return done;
}

/** What `pin` in the stack's `upgrades/lib.sh` says about a `.env` value it left alone (v0.3.25). */
const KEPT_PIN_NOTICE = /^([A-Z][A-Z0-9_]*)=.* in \.env is kept; this release ships .*\.$/;

/** The notices without those about `keys`, image keys Boundary itself kept: the user didn't set them. */
export function withoutKeptPinNotices(notices: StackUpgradeMessage[], keys: ReadonlySet<string>): StackUpgradeMessage[] {
  return notices.filter(({ message }) => !keys.has(KEPT_PIN_NOTICE.exec(message)?.[1] ?? ''));
}

/** The user's view of a finished run, kept beside the provision marker. */
function upgradeResultFor(done: StackUpgradeDone, keptPins: ReadonlySet<string>, at: Date): LocalStackUpgradeResult {
  return {
    from: done.from,
    to: done.to,
    at: at.toISOString(),
    needsUser: done.needsUser.map(({ id, message, version }) => ({ id, message, version })),
    notices: withoutKeptPinNotices(done.notices, keptPins),
  };
}

export interface PendingUpgradeDeps {
  pending: () => { from: { ref: string; version: string | null }; to: { ref: string; version: string | null } } | null;
  /** True when the new tree has `scripts/upgrade.sh`. */
  hasUpgradeScript: () => Promise<boolean>;
  runScript: RunStackUpgradeOptions['runScript'];
  scriptEnv: () => Promise<NodeJS.ProcessEnv>;
  /** Image keys the pin sync kept on an add-on version Boundary installed. */
  keptPins: ReadonlySet<string>;
  finish: (options: { hermesBootstrapForce: boolean }) => Promise<void>;
  saveResult: (result: LocalStackUpgradeResult) => void;
  log: (message: string, details: Record<string, unknown>) => void;
  onProgress?: (message: string) => void;
  now?: () => Date;
}

/**
 * After setup.sh and the image pin sync on a pin move: run the upgrade hooks between the old
 * tree's release and the new one, keep what they left for the user, and ask the next `up` to
 * run the Hermes bootstraps in full when any hook ran. Nothing happens when no move is pending.
 * A move from a tree whose release Boundary can't tell is logged and let through without hooks.
 * A failing hook rejects, and the move stays pending so the next start runs setup.sh and the
 * hooks again (the stack's hooks are idempotent and skip backups they already made).
 *
 * The image pin sync runs first on purpose: it moves HERMES_AGENT_IMAGE_TAG, so v0.3.18's hook
 * skips its `data/hermes` copy, which Boundary's own `data/` backup already holds.
 */
export async function runPendingLocalUpgrade(deps: PendingUpgradeDeps): Promise<LocalStackUpgradeResult | null> {
  const pending = deps.pending();
  if (!pending) return null;
  const { from, to } = pending;
  if (!from.version || !to.version || !(await deps.hasUpgradeScript())) {
    deps.log('stack upgrade hooks skipped', {
      fromRef: from.ref,
      fromVersion: from.version,
      toVersion: to.version,
      reason: !from.version ? 'unknown_from' : !to.version ? 'unknown_to' : 'no_upgrade_sh',
    });
    await deps.finish({ hermesBootstrapForce: false });
    return null;
  }
  if (from.version === to.version) {
    await deps.finish({ hermesBootstrapForce: false });
    return null;
  }
  deps.onProgress?.(`Running the agent stack’s upgrade steps from ${from.version}…`);
  const startedAt = Date.now();
  let done: StackUpgradeDone;
  try {
    done = await runStackUpgradeHooks({
      from: from.version,
      to: to.version,
      runScript: deps.runScript,
      env: await deps.scriptEnv(),
      onProgress: deps.onProgress,
    });
  } catch (error) {
    deps.log('stack upgrade hooks failed', {
      from: from.version,
      to: to.version,
      ms: Date.now() - startedAt,
      reason: error instanceof StackUpgradeError ? error.reason : 'exception',
      message: errorText(error).slice(0, 300),
      logTail: error instanceof StackUpgradeError ? error.logTail : [],
    });
    throw error;
  }
  deps.log('stack upgrade hooks finished', {
    from: done.from,
    to: done.to,
    hooks: done.hooks,
    ms: Date.now() - startedAt,
    needsUser: done.needsUser.map((n) => n.id),
    notices: done.notices.length,
  });
  const result = upgradeResultFor(done, deps.keptPins, (deps.now ?? (() => new Date()))());
  deps.saveResult(result);
  await deps.finish({ hermesBootstrapForce: done.hooks.length > 0 });
  return result;
}
