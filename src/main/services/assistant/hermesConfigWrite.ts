/**
 * Writes Hermes profile settings through the one-run apply (hermesConfigApply.ts).
 */
import type { StackFiles } from '../stackHost/types';
import {
  buildHermesConfigApplyInput,
  hasHermesWrites,
  HERMES_CONFIG_APPLY_ARGS,
  hermesEnvRefNames,
  hermesWritesNeedRestart,
  parseHermesConfigApplyOutput,
  planHermesProfileWrites,
  readHermesProfileConfig,
  type DesiredHermesProfile,
  type HermesProfileWrites,
} from './hermesConfigApply';
import { readHermesProfileEnv } from './hermes/hermesProfilePaths';
import { persistDebugLog } from '../../persistDebugLog';
import { emitProgress } from './stackLifecycle';
import { addsMcpServer, changesCronFence, noteCronFenceOwed } from './hermesCronFence';

/** The stack a write goes to: its files, and compose with the program's input on stdin. */
export interface HermesConfigTarget {
  files: StackFiles;
  composeWithInput: (
    args: string[],
    input: string,
    options?: { timeout?: number }
  ) => Promise<{ stdout: string; stderr: string; code: number | null }>;
}

/**
 * Bring each profile to `desired`, writing only what differs, every profile in one container
 * run. Profiles whose folder doesn't exist yet are skipped (Hermes creates them). A failure in
 * a `required` profile throws; others are logged. Returns whether Hermes must restart to read
 * what changed. A profile that gains an MCP server, or whose server's `cron_fence` changes, is
 * marked for the cron fence (hermesCronFence.ts); the caller runs it once its writes are done.
 */
export async function writeHermesConfig(
  target: HermesConfigTarget,
  desired: readonly DesiredHermesProfile[],
  options: { required: readonly string[]; /** No lifecycle progress line, for writes outside a start. */ quiet?: boolean }
): Promise<{ restart: boolean; profiles: string[] }> {
  const { files } = target;
  const writes: HermesProfileWrites[] = [];
  const missing: string[] = [];
  const fenceOwed: string[] = [];
  for (const want of desired) {
    const current = await readHermesProfileConfig(files, want.profile);
    if (current === undefined) {
      missing.push(want.profile);
      continue;
    }
    // `.env` is read only when a stored value is a `${NAME}` reference (Hermes's secret refs).
    const env = hermesEnvRefNames(want, current).length ? await readHermesProfileEnv(files, want.profile) : {};
    const planned = planHermesProfileWrites(want, current, env);
    if (!hasHermesWrites(planned)) continue;
    writes.push(planned);
    const pairs = [...planned.set, ...planned.entries];
    if (addsMcpServer(current, pairs.map(([key]) => key)) || changesCronFence(current, pairs)) {
      fenceOwed.push(want.profile);
    }
  }
  const profiles = writes.map((w) => w.profile);
  persistDebugLog('assistant-stack', 'Hermes settings planned', {
    // Keys only: values can carry tokens.
    writes: writes.map((w) => ({
      profile: w.profile,
      keys: [...w.set, ...w.entries].map(([key]) => key),
      ...(w.remove.length ? { removed: w.remove } : {}),
    })),
    ...(missing.length ? { missing } : {}),
  });
  if (writes.length === 0) return { restart: false, profiles };

  if (!options.quiet) {
    emitProgress(`Writing Hermes settings for ${writes.length} profile${writes.length === 1 ? '' : 's'}…`);
  }
  const out = await target.composeWithInput(HERMES_CONFIG_APPLY_ARGS, buildHermesConfigApplyInput(writes), {
    timeout: 120_000,
  });
  const results = parseHermesConfigApplyOutput(out.stdout);
  if (!results) {
    // stderr can quote the program's first line, which holds the values, so only its last
    // line's exception name is passed on.
    const lastLine = out.stderr.trim().split('\n').at(-1) ?? '';
    const name = /^([A-Za-z_.]*(?:Error|Exception))\b/.exec(lastLine)?.[1];
    throw new Error(`Hermes settings weren't written (exit ${out.code}${name ? `, ${name}` : ''}).`);
  }
  // A profile that failed partway still has the keys before and after its failure.
  for (const profile of fenceOwed) noteCronFenceOwed(profile);
  for (const result of results) {
    if (!result.error) continue;
    const label = result.profile === '' ? 'default' : result.profile;
    const detail = `${result.error}${result.key ? ` at ${result.key}` : ''}`;
    if (options.required.includes(result.profile)) {
      throw new Error(`Hermes profile “${label}” settings weren't written (${detail}).`);
    }
    persistDebugLog('assistant-stack', 'Hermes profile settings not written', { profile: label, error: detail });
  }
  return { restart: hermesWritesNeedRestart(writes), profiles };
}
