/**
 * Makes a hosted Twenty workspace's read-only key from its owner's sign-in, so a provider with
 * only a read-write key can share the workspace (ADR 0072 §4) without creating a key in Twenty.
 *
 * Twenty (v2.60.3) refuses API keys on every key-making route (`createApiKey`,
 * `generateApiKeyToken`, `POST /rest/apiKeys`: `AccessPolicyGuard` with `apiKey: false`), so
 * the read-write key can't make it. `crm.sh key create --slug <slug> --access read` signs in as
 * the owner instead, with the login on stdin from stack v0.3.20. The key is stored with
 * `addon.sh configure`, which keeps the instance's other settings; the login is never kept.
 *
 * From stack v0.3.24 the sign-in reads the workspace's id and own address with its key first, so an
 * owner who can enter several workspaces on that server gets the right one (CR 0060).
 */
import type { TwentyReadKeyResult } from '../../../shared/types/addons';
import { errorText } from '../../../shared/utils/errorText';
import type { StackFiles } from '../stackHost/types';
import { setInstanceKey, type StackScripts } from './addonInstances';
import { createMemberKey, CrmKeyError, ownerLoginTransport, revokeMemberKey, type KeyTarget, type OwnerLogin } from './crmKeys';
import { listTwentyWorkspaces } from './twentyWorkspaces';
import { ambiguousWorkspaceText } from './twentyWorkspaceIdentity';
import { THIS_HOST } from '../../thisHost';

/** The name Twenty shows for the key, under Settings, then APIs & Webhooks. */
export const readKeyName = (slug: string): string => `Boundary read-only key (crm-${slug})`;

export interface TwentyReadKeyDeps {
  files: StackFiles;
  stack: StackScripts;
  /** Whether the stack runs on another computer. */
  remote: boolean;
}

const STORE_FAILED = 'The agent stack couldn’t store the new read-only key.';

const refused = (message: string): TwentyReadKeyResult => ({ ok: false, message });

/** Why `slug` can't get a made key, or null when it can. */
async function refusal(files: StackFiles, slug: string): Promise<string | null> {
  const workspace = (await listTwentyWorkspaces(files)).find((w) => w.slug === slug);
  if (!workspace) return `crm-${slug} isn’t connected any more.`;
  if (workspace.local) return `crm-${slug} is ${THIS_HOST}’s Twenty.`;
  if (workspace.hasReadKey) return `crm-${slug} already has a read-only key.`;
  if (!workspace.hasWriteKey) return `crm-${slug} has no read-write key.`;
  return null;
}

/**
 * Signs in as `owner`, mints a read-only key named {@link readKeyName} and stores it as the
 * workspace's `key_ro`. When the stack can't store it, revokes it with the same sign-in. A
 * failure the stack or Twenty names comes back as `{ ok: false }`; anything else throws.
 * Run it under the add-on lock.
 */
export async function makeTwentyReadKey(deps: TwentyReadKeyDeps, slug: string, owner: OwnerLogin): Promise<TwentyReadKeyResult> {
  const why = await refusal(deps.files, slug);
  if (why) return refused(why);

  let target: KeyTarget;
  try {
    target = { slug, owner, ...(await ownerLoginTransport(deps.files, deps.remote)) };
  } catch (error) {
    return refused(errorText(error, 'The agent stack can’t take the owner’s sign-in.'));
  }

  let key: { id: string; token: string };
  try {
    key = await createMemberKey(deps.stack, { ...target, name: readKeyName(slug), access: 'read' });
  } catch (error) {
    if (error instanceof CrmKeyError && error.reason === 'ambiguous_workspace') return refused(ambiguousWorkspaceText(slug));
    if (error instanceof CrmKeyError) return refused(error.message);
    throw error;
  }

  try {
    await setInstanceKey(deps.stack, 'twenty', slug, 'key_ro', key.token);
    return { ok: true };
  } catch {
    try {
      await revokeMemberKey(deps.stack, { ...target, id: key.id });
      return refused(STORE_FAILED);
    } catch {
      return { ok: false, message: STORE_FAILED, leftKey: readKeyName(slug) };
    }
  }
}
