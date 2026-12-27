import type { AddonCatalogEntry } from '../../../shared/types/addons';
import { readStackEnv } from '../assistant/stackEnv';
import type { StackFiles } from '../stackHost/types';

/**
 * The host port an add-on publishes on: its catalog `port.envKey` from the stack's `.env`, which
 * the add-on's compose file reads as `${KEY:-default}`, else `port.default` when the key is unset
 * or not a port number.
 */
export async function readAddonPort(
  files: StackFiles,
  port: NonNullable<AddonCatalogEntry['port']>
): Promise<number> {
  const value = Number((await readStackEnv(files, 'stack', '.env'))[port.envKey]);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : port.default;
}
