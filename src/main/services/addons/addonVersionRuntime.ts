import type { UpdatableAddonId } from '../../../shared/types/addonUpdates';
import { errorText } from '../../../shared/utils/errorText';
import { persistDebugLog } from '../../persistDebugLog';
import { stackMode } from '../assistant/localStackMode';
import { tryResolveAssistantRoot } from '../assistant/resolveAssistantRoot';
import { projectEnvAt } from '../assistant/stackAccess';
import { forgetAddonVersion } from '../assistant/stackImagePins';

/**
 * `forgetAddonVersion` on the stack Boundary manages on this computer, the only one with records.
 * Never throws: the add-on's data is gone by then, and a record left behind matches the version
 * `.env` still names.
 */
export async function forgetAddonVersionHere(id: UpdatableAddonId): Promise<void> {
  // No root resolves while the stack is on another computer.
  const { root } = tryResolveAssistantRoot();
  if (!root || stackMode().kind !== 'managed') return;
  try {
    await forgetAddonVersion(root, projectEnvAt(root), id);
  } catch (error) {
    persistDebugLog('addons', 'installed version not forgotten', { id, error: errorText(error).slice(0, 300) });
  }
}
