/**
 * Keeps the stack's cron fence in step with the MCP servers Boundary adds to or removes from a
 * profile's `config.yaml` (CR 0036).
 *
 * The bootstrap pins each profile's `platform_toolsets.cron` to the MCP servers it found there,
 * and Hermes treats that list as an allowlist. A server Boundary adds later doesn't reach cron
 * jobs without their own `enabled_toolsets`, and removing the only server on the list gives
 * those jobs every enabled server, mail included. From stack v0.3.19, `scripts/cron-fence.sh
 * [--profile NAME]` pins the list again on a running install without restarting anything;
 * Hermes rereads `config.yaml` on each cron run.
 *
 * From v0.3.20 an `mcp_servers` entry may carry `cron_fence` (CR 0036 R2/R3): `fenced` keeps it
 * off the cron list whatever its address, and `allowed` keeps it on at the address of an add-on
 * that sets `permissions.cronClientAllow`. A stack before v0.3.20 ignores the key.
 *
 * Writers mark a profile with {@link noteCronFenceOwed}; whoever finishes a batch of writes calls
 * {@link runOwedCronFence}, so a batch costs one fence run and the fence never edits a
 * `config.yaml` while Boundary is still writing it.
 */
import { createSerialQueue } from '../../../shared/utils/serialQueue';
import { persistDebugLog } from '../../persistDebugLog';
import type { StackCommands, StackFiles } from '../stackHost/types';
import { errorName } from '../../../shared/utils/errorText';

export const CRON_FENCE_SCRIPT = 'scripts/cron-fence.sh';

/** The values of an entry's `cron_fence` that Boundary writes. */
export type CronFenceMark = 'fenced' | 'allowed';

/** A container start plus about 1.6 s per profile (stack docs/cron-fence.md). */
const CRON_FENCE_TIMEOUT_MS = 180_000;

/** Profiles ('' is the default one) whose MCP servers changed since the last fence run. */
const owed = new Set<string>();

/** Mark `profile` as needing the fence after its `mcp_servers` gained or lost a server. */
export function noteCronFenceOwed(profile: string): void {
  owed.add(profile);
}

/** The script's arguments: one profile by name (`default` for ''), or every profile. */
export function cronFenceArgs(profiles: readonly string[]): string[] {
  if (profiles.length !== 1) return [];
  return ['--profile', profiles[0] === '' ? 'default' : profiles[0]!];
}

/** Server names under `mcp_servers.` in `keys`, without duplicates. */
export function mcpServerNames(keys: readonly string[]): string[] {
  const names = new Set<string>();
  for (const key of keys) {
    const match = /^mcp_servers\.([^.]+)/.exec(key);
    if (match) names.add(match[1]!);
  }
  return [...names];
}

/**
 * Whether writing `keys` into a profile whose parsed config is `current` adds an MCP server it
 * doesn't have. An unreadable config (`null`) counts as adding one.
 */
export function addsMcpServer(current: Record<string, unknown> | null, keys: readonly string[]): boolean {
  const names = mcpServerNames(keys);
  if (names.length === 0) return false;
  if (current === null) return true;
  const servers = current.mcp_servers;
  const existing = servers && typeof servers === 'object' && !Array.isArray(servers) ? (servers as Record<string, unknown>) : {};
  return names.some((name) => existing[name] === undefined);
}

function cronFenceOf(current: Record<string, unknown> | null, name: string): unknown {
  const servers = current?.mcp_servers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return undefined;
  const entry = (servers as Record<string, unknown>)[name];
  return entry && typeof entry === 'object' && !Array.isArray(entry)
    ? (entry as Record<string, unknown>).cron_fence
    : undefined;
}

/**
 * Whether writing `pairs` into a profile whose parsed config is `current` changes an existing
 * server's `cron_fence`: a whole `mcp_servers.<name>` entry, or its `mcp_servers.<name>.cron_fence`
 * key. The fence reads the key only when it runs, so a change needs a run.
 */
export function changesCronFence(
  current: Record<string, unknown> | null,
  pairs: ReadonlyArray<readonly [string, unknown]>
): boolean {
  return pairs.some(([key, value]) => {
    const whole = /^mcp_servers\.([^.]+)$/.exec(key);
    if (whole) {
      const next = value && typeof value === 'object' ? (value as Record<string, unknown>).cron_fence : undefined;
      return next !== cronFenceOf(current, whole[1]!);
    }
    const mark = /^mcp_servers\.([^.]+)\.cron_fence$/.exec(key);
    return mark ? value !== cronFenceOf(current, mark[1]!) : false;
  });
}

/** `cron-fence.sh`'s line for a `cron_fence` it refused or didn't know (stack docs/extending.md). */
const CRON_FENCE_WARNING = /^WARNING: cron_fence\b/;

export interface CronFenceAccess {
  files: Pick<StackFiles, 'exists'>;
  scriptEnv: () => Promise<NodeJS.ProcessEnv>;
  runScript: StackCommands['runScript'];
}

async function defaultAccess(): Promise<CronFenceAccess> {
  // Loaded on use: stackAccess imports the config writer, which imports this module.
  const { getStackFiles } = await import('../stackHost/activeStack');
  const stackAccess = () => import('./stackAccess').then((m) => m.getAssistantStackAccess());
  return {
    files: getStackFiles(),
    scriptEnv: async () => (await stackAccess()).scriptEnv([]),
    runScript: async (script, args, options) => (await stackAccess()).runScript(script, args, options),
  };
}

const serial = createSerialQueue();

/**
 * Run `cron-fence.sh` for the profiles marked since the last run. Does nothing when none are.
 * A stack without the script (before v0.3.19) is left to its next bootstrap run, which fences
 * every profile. When the bootstrap container fails (exit 1) the profiles stay marked for the
 * next call. Never throws; the log gets profiles, exit code and time only.
 */
export function runOwedCronFence(access?: CronFenceAccess): Promise<void> {
  return serial(async () => {
    if (owed.size === 0) return;
    const profiles = [...owed];
    owed.clear();
    const started = Date.now();
    // Names a server, a profile and a reason; nothing a person wrote.
    const warnings: string[] = [];
    let code: number;
    try {
      const resolved = access ?? (await defaultAccess());
      if (!(await resolved.files.exists('stack', CRON_FENCE_SCRIPT))) {
        persistDebugLog('assistant-stack', 'cron fence script missing; next bootstrap fences', { profiles });
        return;
      }
      const args = cronFenceArgs(profiles);
      code = await resolved.runScript(CRON_FENCE_SCRIPT, args, {
        env: await resolved.scriptEnv(),
        timeoutMs: CRON_FENCE_TIMEOUT_MS,
        timeoutLine: `cron-fence.sh ran for more than ${CRON_FENCE_TIMEOUT_MS / 1000} s and was stopped.`,
        onStdout: (line) => {
          if (CRON_FENCE_WARNING.test(line)) warnings.push(line);
        },
        onStderr: () => undefined,
      });
    } catch (error) {
      persistDebugLog('assistant-stack', 'cron fence not run', {
        profiles,
        error: errorName(error),
      });
      for (const profile of profiles) owed.add(profile);
      return;
    }
    // 0 done; 2 bad arguments and 3 a profile with no config.yaml won't change on a retry.
    if (code !== 0 && code !== 2 && code !== 3) for (const profile of profiles) owed.add(profile);
    persistDebugLog('assistant-stack', 'cron fence', {
      profiles,
      code,
      ms: Date.now() - started,
      ...(warnings.length ? { warnings } : {}),
    });
  });
}

export const cronFenceTestHooks = {
  owed: (): string[] => [...owed],
  reset(): void {
    owed.clear();
  },
};
