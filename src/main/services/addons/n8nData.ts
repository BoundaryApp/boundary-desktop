import type { StackFiles } from '../stackHost/types';
import { APP_NAME } from '../../../shared/buildIdentity';
import { errorText } from '../../../shared/utils/errorText';
import { StepFailed } from './addonRunState';

// Where n8n's data is in the managed stack. The stack's compose files keep it in the volumes
// `n8n_storage` and `gptr_outputs`, and `addon.sh remove n8n --delete-data` deletes only those
// (`data.volumes` in addons/n8n/addon.json, `remove_data` in scripts/addon.sh, v0.3.25). Boundary's
// overlay binds folders over both, so Compose doesn't create the volumes and Boundary deletes the
// folders itself. Both binds are under BOUNDARY_ASSISTANT_DATA, which is the `data` location and
// not the folder ASSISTANT_DATA_ROOT names.

/** n8n's workflows, credentials and run history (`/home/node/.n8n`). */
const N8N_FOLDER = 'n8n';

/** What Remove deletes: n8n's folder, and GPT Researcher's reports, which its manifest counts as n8n's. */
const REMOVED_FOLDERS = [N8N_FOLDER, 'gptr/outputs'] as const;

/** Files that don't mean n8n ever ran. */
const PLACEHOLDERS = new Set(['.gitkeep', '.DS_Store']);

/**
 * Whether n8n's workflows are on this Mac. Every start makes the folder (`ensureAssistantDataDirs`),
 * so an empty one is a no. One that can't be read counts as data, so Remove stays on offer.
 */
export async function n8nDataLeft(files: StackFiles): Promise<boolean> {
  try {
    return ((await files.list('data', N8N_FOLDER)) ?? []).some((name) => !PLACEHOLDERS.has(name));
  } catch {
    return true;
  }
}

/** The names in a folder; none when it's missing. Fails when the folder, or one above it, is a link. */
async function ownEntries(files: StackFiles, folder: string): Promise<string[]> {
  const names = await files.list('data', folder);
  if (names === null) return [];
  if ((await files.realpath('data', folder)) !== folder) {
    throw new StepFailed(
      'delete-data',
      `The stack’s data/${folder} is a link to another folder, so ${APP_NAME} didn’t delete what’s in it. Replace the link with a folder, then try again.`,
      []
    );
  }
  return names;
}

async function reportingFolder<T>(folder: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StepFailed) throw error;
    throw new StepFailed('delete-data', `Couldn’t delete the stack’s data/${folder}: ${errorText(error)}`, []);
  }
}

/** Throws StepFailed when a folder Remove deletes is reached through a link. Deletes nothing. */
export async function checkN8nFolders(files: StackFiles): Promise<void> {
  for (const folder of REMOVED_FOLDERS) await reportingFolder(folder, () => ownEntries(files, folder));
}

/**
 * Empties the folders, after `remove --delete-data` took away the containers that write to them.
 * The folders stay, since a missing bind source fails `up` on Podman. A link inside one is
 * unlinked, never followed. Throws StepFailed.
 */
export async function deleteN8nFolders(files: StackFiles): Promise<void> {
  await checkN8nFolders(files);
  for (const folder of REMOVED_FOLDERS) {
    await reportingFolder(folder, async () => {
      for (const name of await ownEntries(files, folder)) await files.remove('data', `${folder}/${name}`);
    });
  }
}
