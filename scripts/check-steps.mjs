/**
 * Turns package.json's `type-check` script into the parallel steps `scripts/check.mjs` runs, so a
 * tsconfig added there is checked by `bun run check` (and so by `land`) as well as by Test Build,
 * which runs `bun run type-check`.
 */

/** Where the check keeps each config's build info. Git ignores it, and it goes with the install. */
const buildInfoDir = 'node_modules/.cache/check-tsc';

/**
 * One step per `tsc -p <config>` part of `type-check`, named after its config. Throws on any
 * other part, so a command check.mjs can't run as a step stops the check rather than being
 * skipped. Each step is incremental: a repeat run in the same checkout rechecks only what changed.
 *
 * @param {string} script
 * @returns {{ name: string, cmd: string[] }[]}
 */
export function typeCheckSteps(script) {
  return script.split('&&').map((part) => {
    const match = part.trim().match(/^tsc -p (\S+)$/);
    if (!match) {
      throw new Error(`check: type-check part "${part.trim()}" isn't "tsc -p <config>"; teach scripts/check-steps.mjs to run it`);
    }
    const buildInfo = `${buildInfoDir}/${match[1].replace(/[^\w.-]+/g, '-')}.tsbuildinfo`;
    return {
      name: `tsc (${match[1]})`,
      cmd: ['bunx', 'tsc', '-p', match[1], '--incremental', '--tsBuildInfoFile', buildInfo],
    };
  });
}
