/**
 * `bun run check`: every step Test Build runs, in stages. The first stage runs type
 * checking, lint and the static checks at the same time; the second runs the unit tests alone,
 * since vitest already uses every core. A checkout with extra stages in `check-stages.mjs` (see
 * `extraStages`) runs them too. Every step runs even when an earlier one fails, so one run reports
 * all failures.
 *
 * A worktree without its own install gets `bun install` first. Each step's output is printed
 * when it finishes, then a table of times. When any step failed, the failed steps' output is also
 * saved under the shared git folder's `check-failures/`, and the run exits 1.
 *
 *   node scripts/check.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  brokenLinkDependencies,
  foreignWorkspaceLinks,
  sharedNodeModules,
  staleExactDependencies,
  unlinkedWorkspaces,
} from './workspace-install.mjs';

/**
 * Steps a checkout adds to the public ones. The file is absent from the public tree, where both
 * lists stay empty. Its default export is `{ withStatic, afterTests }`: `withStatic` holds steps
 * that run beside the static checks, and `afterTests` holds stages that run after the unit tests,
 * which use every core.
 */
const extraStagesFile = join('private', 'check-stages.mjs');
const extraStages = existsSync(extraStagesFile)
  ? (await import(pathToFileURL(resolve(extraStagesFile)).href)).default
  : {};

/**
 * The static checks are the parts of package.json's `check:static`, run here as parallel steps.
 * Test Build runs the same scripts as named steps, and the pre-push hook runs `check:static`.
 */
const staticChecks = JSON.parse(readFileSync('package.json', 'utf8'))
  .scripts['check:static'].split('&&')
  .map((part) => part.trim().replace(/^bun run /, ''));

/**
 * Fails when Test Build's `bun run check:*` steps aren't `check:static`'s parts in the same order,
 * so the two lists can't drift.
 */
function matchTestBuild() {
  const started = performance.now();
  const name = 'check:static matches Test Build';
  const workflow = readFileSync('.github/workflows/test-build.yml', 'utf8');
  const steps = [...workflow.matchAll(/run: bun run (check:[\w-]+)/g)].map((m) => m[1]);
  const ok = steps.join(' ') === staticChecks.join(' ');
  const seconds = (performance.now() - started) / 1000;
  process.stdout.write(`\n── ${name} (${seconds.toFixed(1)}s${ok ? '' : ', exit 1'})\n`);
  if (!ok) {
    process.stdout.write(`check:static:  ${staticChecks.join(' ')}\ntest-build.yml: ${steps.join(' ')}\n`);
  }
  return { name, code: ok ? 0 : 1, seconds };
}

/** Script names refer to package.json, so Test Build and this run the same commands. */
const stages = [
  [
    // `type-check` as two parallel steps.
    { name: 'tsc (src and tests)', cmd: ['bunx', 'tsc', '-p', 'tsconfig.test.json'] },
    { name: 'tsc (tooling)', cmd: ['bunx', 'tsc', '-p', 'tsconfig.tooling.json'] },
    { name: 'tsc (circles package)', cmd: ['bunx', 'tsc', '-p', 'packages/circles/tsconfig.json'] },
    // `lint` on several threads. Test Build runs it on one, within the runner's memory.
    { name: 'lint', cmd: ['bunx', 'eslint', '--concurrency', 'auto', '.'] },
    ...staticChecks.map((script) => ({ name: script, cmd: ['bun', 'run', script] })),
    ...(extraStages.withStatic ?? []),
  ],
  [{ name: 'test', cmd: ['bun', 'run', 'test'] }],
  ...(extraStages.afterTests ?? []),
];

function run(step) {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(step.cmd[0], step.cmd.slice(1), { cwd: step.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => chunks.push(c));
    let finished = false;
    // A spawn failure emits 'error' and then 'close'; report the first.
    const finish = (code, error) => {
      if (finished) return;
      finished = true;
      const seconds = (performance.now() - started) / 1000;
      const output = Buffer.concat(chunks).toString() + (error ? `${error.message}\n` : '');
      process.stdout.write(`\n── ${step.name} (${seconds.toFixed(1)}s${code === 0 ? '' : `, exit ${code}`})\n`);
      process.stdout.write(output.endsWith('\n') || output === '' ? output : `${output}\n`);
      resolve({ name: step.name, code, seconds, output });
    };
    child.on('error', (error) => finish(127, error));
    child.on('close', (code, signal) => finish(code ?? (signal ? 128 : 1)));
  });
}

/**
 * A worktree without its own install loads `@boundary/circles` from the root checkout and fails
 * unrelated tests, and one whose `node_modules` was copied from another checkout has `link:`
 * dependencies that point nowhere (see scripts/workspace-install.mjs). One installed before main
 * added a workspace or bumped an exact pin lacks that link or holds the old version. In each case,
 * install first. Skipped when every workspace is linked into this checkout, every `link:`
 * dependency resolves and every exact pin is installed at its version, as in CI and the root
 * checkout.
 *
 * A `node_modules` that is a symlink to another checkout's is removed first (the link only), so
 * the install writes this checkout's own. Installing through it would point the other checkout's
 * `@boundary/circles` at this worktree, and that link dangles once the worktree is removed.
 */
async function installIfForeign() {
  const root = process.cwd();
  const foreign = foreignWorkspaceLinks(root);
  const broken = brokenLinkDependencies(root);
  const unlinked = unlinkedWorkspaces(root).filter((name) => !foreign.includes(name));
  const stale = staleExactDependencies(root);
  if (foreign.length === 0 && broken.length === 0 && unlinked.length === 0 && stale.length === 0) return [];
  const why = [
    ...(foreign.length ? [`${foreign.join(', ')} resolves outside this checkout`] : []),
    ...(broken.length ? [`${broken.join(', ')} doesn’t resolve`] : []),
    ...(unlinked.length ? [`workspace ${unlinked.join(', ')} isn’t linked here`] : []),
    ...(stale.length ? [`${stale.join(', ')} is out of date`] : []),
  ].join('; ');
  process.stdout.write(`\n${why}; running bun install first\n`);
  if (sharedNodeModules(root)) {
    process.stdout.write('node_modules is a symlink to another checkout’s; replacing it with this checkout’s own install\n');
    unlinkSync(join(root, 'node_modules'));
  }
  const result = await run({ name: 'bun install (worktree)', cmd: ['bun', 'install', '--frozen-lockfile'] });
  return [result];
}

const results = [matchTestBuild(), ...(await installIfForeign())];
for (const stage of stages) {
  results.push(...(await Promise.all(stage.map(run))));
}

const width = Math.max(...results.map((r) => r.name.length));
const table = results
  .map((r) => `${r.name.padEnd(width)}  ${r.seconds.toFixed(1).padStart(6)}s  ${r.code === 0 ? 'ok' : `FAILED (exit ${r.code})`}\n`)
  .join('');
const failed = results.filter((r) => r.code !== 0);
process.stdout.write(`\n${table}`);
process.stdout.write(failed.length ? `check: ${failed.length} of ${results.length} failed\n` : `check: all ${results.length} passed\n`);
if (failed.length) saveFailure(failed, table);
process.exitCode = failed.length ? 1 : 0;

/**
 * Keep each failed step's whole output in the git folder every worktree shares, so a failure
 * can be read after its worktree is gone. `land` prints only to its caller, which often keeps
 * just the tail, and that tail rarely names the failing test.
 */
function saveFailure(steps, summary) {
  const git = (...args) => spawnSync('git', args, { encoding: 'utf8' }).stdout?.trim() ?? '';
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!common) return;
  const dir = join(common, 'check-failures');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const branch = (git('symbolic-ref', '--quiet', '--short', 'HEAD') || 'detached').replace(/[^\w.-]+/g, '-');
  const file = join(dir, `${stamp}-${branch}.log`);
  const body = [
    `head ${git('rev-parse', 'HEAD')}\ntree ${git('rev-parse', 'HEAD^{tree}')}\ncwd ${process.cwd()}\n`,
    summary,
    ...steps.map((r) => `\n── ${r.name} (exit ${r.code})\n${r.output ?? ''}`),
  ].join('\n');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, body);
    process.stdout.write(`check: failed steps' output saved to ${file}\n`);
  } catch (error) {
    process.stdout.write(`check: could not save the failure log: ${error.message}\n`);
  }
}
