import { globSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

/**
 * Which unit test files run in a lighter setup. Vitest gives each file its own process, and a
 * renderer file its own happy-dom; for most files that costs more than their tests do. The files
 * picked here share worker processes, so each worker loads a module once (vitest.config.ts).
 *
 * A file is picked by its source, so a new test needs no registration. A file that leaves state
 * behind, or needs modules loaded fresh, opts out with a comment: `// @own-worker: <reason>`.
 */

/** What makes a file unsafe to share a worker: it changes modules or the process, or asks not to. */
const NEEDS_OWN_WORKER = [
  /@own-worker\b/,
  /@vitest-environment\b/,
  // Module mocks and reloads: a module an earlier file loaded stays cached.
  /\bvi\.(?:mock|doMock|hoisted|resetModules|importActual)\b/,
  /\bvi\.useFakeTimers\b/,
  /\bprocess\.(?:env|chdir)\b/,
  // A stand-in for a Node module or global also sees calls an earlier file's code makes late.
  /\bvi\.stubGlobal\b/,
  /\bvi\.spyOn\(\s*(?:fs|fsp|os|net|dns|http|https|crypto|childProcess|child_process|process|console|globalThis)\b/,
  // The setup file mocks these again for each file, while cached modules keep the earlier mock.
  /from ['"]electron(?:-store)?['"]/,
];

/** What a renderer test that needs a window mentions. */
const NEEDS_DOM = [
  /\brender(?:Hook)?\(/,
  /\b(?:document|window|navigator|localStorage|sessionStorage|createElement|HTMLElement)\b/,
  /\bEvent\(/,
  /react-dom/,
  /electronAPI/i,
  /__tests__\/(?:asMac|macWindow)['"]/,
];

const matchesAny = (source: string, patterns: RegExp[]) => patterns.some((pattern) => pattern.test(source));

/** True when a main-process test can share its worker with other files. */
export const canShareWorker = (source: string): boolean => !matchesAny(source, NEEDS_OWN_WORKER);

/** True when a renderer test can run in plain Node, sharing its worker. */
export const isPlainLogic = (file: string, source: string): boolean =>
  file.endsWith('.ts') && canShareWorker(source) && !matchesAny(source, NEEDS_DOM);

/** The files under `include` that `pick` accepts, relative to `root`. */
export function pickTestFiles(
  root: string,
  include: string[],
  pick: (file: string, source: string) => boolean
): string[] {
  const files = new Set(
    include.flatMap((pattern) => globSync(pattern, { cwd: root }).map((file) => relative(root, resolve(root, file))))
  );
  return [...files]
    .filter((file) => !/\.(?:stack|net|live|podman)\.test\.ts$/.test(file))
    .filter((file) => pick(file, readFileSync(resolve(root, file), 'utf8')))
    .sort();
}
