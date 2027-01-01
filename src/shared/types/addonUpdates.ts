import type { AddonId } from './addons';

/** Add-ons whose server is a published image the stack names in `.env`. The others are built from its tree. */
export const UPDATABLE_ADDONS = ['twenty', 'actual', 'n8n', 'lightrag', 'vikunja'] as const satisfies readonly AddonId[];
export type UpdatableAddonId = (typeof UPDATABLE_ADDONS)[number];

export function isUpdatableAddonId(value: unknown): value is UpdatableAddonId {
  return UPDATABLE_ADDONS.some((id) => id === value);
}
