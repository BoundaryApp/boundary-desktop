import type { AddonStepId } from '../../../shared/types/addons';
import type { StepNote } from '../runs/runProgress';
import { StepFailed, errorLines, stderrLines } from './addonRunState';
import { getContainerRuntime } from '../containerRuntime/resolveContainerRuntime';
import { runCli } from '../containerRuntime/runCli';
import type { StackFiles } from '../stackHost/types';
import { TWENTY_STORE } from './twentyWorkspaces';

// Pieces of "Remove and delete data" that Twenty's and Actual's installers share. The installers
// run the steps (twentyInstaller.ts, actualInstaller.ts).

/**
 * The images `services` use, from `compose config --format json`, each once. Throws when the
 * output isn't JSON or names no image for them.
 */
function composeImages(stdout: string, services: string[]): string[] {
  const parsed = JSON.parse(stdout) as { services?: Record<string, { image?: unknown }> };
  const images = new Set<string>();
  for (const name of services) {
    const image = parsed.services?.[name]?.image;
    if (typeof image === 'string' && image) images.add(image);
  }
  if (!images.size) throw new Error(`compose config names no image for ${services.join(', ')}.`);
  return [...images];
}

const COMPOSE_CONFIG_UNREADABLE = "compose config didn't print the expected JSON.";

/** The images a removal deletes, or the lines its delete-images step fails with. */
export interface ImagesToRemove {
  images: string[];
  error: string[] | null;
}

/**
 * Reads the images `services` use before a removal stops or deletes anything: compose config
 * names them only while the stack file is readable. `composeConfig` resolves the stdout of
 * `compose config --format json`. A failure keeps compose's stderr at most, because its stdout
 * and a parse error's text can quote the whole config.
 */
export async function readImagesBeforeRemoval(
  composeConfig: () => Promise<string>,
  services: string[]
): Promise<ImagesToRemove> {
  let stdout: string;
  try {
    stdout = await composeConfig();
  } catch (error) {
    return { images: [], error: stderrLines(error, 'compose config exited with an error.') };
  }
  try {
    return { images: composeImages(stdout, services), error: null };
  } catch {
    return { images: [], error: [COMPOSE_CONFIG_UNREADABLE] };
  }
}

/**
 * The delete-images step: fails with what {@link readImagesBeforeRemoval} held, else removes the
 * images. Resolves with the step's note: the images another container still uses, as `extra.kept`.
 */
export async function deleteImagesStep(
  name: string,
  { images, error }: ImagesToRemove,
  removeImages: (images: string[]) => Promise<{ kept: string[] }>
): Promise<Partial<Record<AddonStepId, StepNote>>> {
  if (error) throw new StepFailed('delete-images', `The stack's compose file didn't name ${name}'s images.`, error);
  let kept: string[];
  try {
    ({ kept } = await removeImages(images));
  } catch (rmError) {
    throw new StepFailed('delete-images', `${name}'s images couldn't be deleted.`, errorLines(rmError));
  }
  if (!kept.length) return {};
  return {
    'delete-images': {
      detail: `Kept ${kept.join(', ')}: another container uses ${kept.length === 1 ? 'it' : 'them'}.`,
      extra: { kept },
    },
  };
}

/** `content` without the lines that set one of `keys`; every other line stays as it was. */
function removeEnvKeys(content: string, keys: string[]): string {
  const drop = new Set(keys);
  return content
    .split('\n')
    .filter((line) => {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      return !(m && drop.has(m[1]));
    })
    .join('\n');
}

/**
 * Deletes the local workspace `main` from the add-on store (its settings and both keys) and the
 * owner login `crm.sh init` wrote to the stack's `.env`. Hosted workspaces stay. Missing files
 * are not an error.
 */
export async function deleteTwentyKeys(files: StackFiles): Promise<void> {
  for (const file of ['instances/main.json', 'secrets/main.key_ro', 'secrets/main.key_rw']) {
    await files.remove('userContent', `${TWENTY_STORE}/${file}`);
  }
  const before = await files.readText('stack', '.env');
  if (before === null) return;
  const after = removeEnvKeys(before, ['TWENTY_USERNAME', 'TWENTY_PASSWORD']);
  if (after !== before) await files.writeText('stack', '.env', after);
}

function failureText(error: unknown): string {
  const e = error as { stderr?: unknown; message?: unknown };
  return `${typeof e?.stderr === 'string' ? e.stderr : ''}\n${String(e?.message ?? error)}`;
}

/**
 * Removes each image with `rm`. Docker refuses an image a container uses with "conflict",
 * Podman with "in use"; those are kept. An image already gone (Docker "No such image", Podman
 * "image not known") is skipped. Any other failure rejects.
 */
export async function removeImagesWith(
  images: string[],
  rm: (image: string) => Promise<unknown>
): Promise<{ removed: string[]; kept: string[] }> {
  const removed: string[] = [];
  const kept: string[] = [];
  for (const image of images) {
    try {
      await rm(image);
      removed.push(image);
    } catch (error) {
      const text = failureText(error);
      if (/no such image|image not known/i.test(text)) continue;
      if (/in use|conflict/i.test(text)) kept.push(image);
      else throw error;
    }
  }
  return { removed, kept };
}

const IMAGE_RM_TIMEOUT_MS = 120_000;

/** {@link removeImagesWith} through the container runtime's CLI (`image rm`). */
export async function removeImagesOnRuntime(images: string[]): Promise<{ removed: string[]; kept: string[] }> {
  const runtime = await getContainerRuntime();
  return removeImagesWith(images, (image) => runCli(runtime, ['image', 'rm', image], { timeout: IMAGE_RM_TIMEOUT_MS }));
}
