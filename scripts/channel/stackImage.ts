/** The image an agent stack release names for an add-on, read from the stack's public repository. */
import { ADDON_IMAGES, composeDefault, parseImageRef, type ImageRef } from '../../src/main/services/addons/addonImages';
import { SOVEREIGN_AGENT_STACK_GITHUB_URL } from '../../src/shared/assistantStackConstants';
import type { UpdatableAddonId } from '../../src/shared/types/addonUpdates';
import { download } from '../confidential/publishedCatalog';

/** `at` is a release tag or a commit. */
export async function stackImage(id: UpdatableAddonId, at: string): Promise<ImageRef & { ref: string }> {
  const { composeFile, key } = ADDON_IMAGES[id];
  const bytes = await download(`${SOVEREIGN_AGENT_STACK_GITHUB_URL}/raw/${encodeURIComponent(at)}/${composeFile}`);
  const ref = bytes && composeDefault(new TextDecoder().decode(bytes), key);
  const parsed = ref ? parseImageRef(ref) : null;
  if (!ref || !parsed) throw new Error(`The stack at ${at} names no image for ${id}.`);
  return { ...parsed, ref };
}
