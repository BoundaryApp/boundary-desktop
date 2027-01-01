import type { AddonListing } from '../../../shared/types/addons';
import { engineCeilingMiB } from '../../../shared/engineSizing';
import { ADDON_CAPABILITIES } from './addonCapabilities';

/** How an add-on that's short of memory could fit. */
export type TurnOffPlan =
  /** Room can be made once the disk or port check passes; nothing has to be turned off. */
  | { kind: 'room-later' }
  /** Turning these off frees enough. `thenRoom`: the engine also has to grow, which its page then offers. */
  | { kind: 'turn-off'; names: string[]; reserveMiB: number; thenRoom: boolean }
  /** Turning off every other add-on wouldn't free enough. `others`: whether any is on. */
  | { kind: 'wont-fit'; others: boolean };

/**
 * What to turn off so `listing` fits, counted against the largest engine its Get can ask for. It
 * names the smallest add-on whose reservation covers the shortfall, else the largest ones until
 * they do. A stopped add-on uses no memory, so it isn't named.
 */
export function turnOffToFit(listing: AddonListing, all: readonly AddonListing[]): TurnOffPlan {
  const { entry, facts } = listing;
  const canGrow = ADDON_CAPABILITIES[entry.id].makeRoom && facts.engineResizable;
  const largestMiB = canGrow ? Math.max(facts.engineMiB, engineCeilingMiB(facts.hostMiB)) : facts.engineMiB;
  const shortMiB = facts.usedMiB + entry.reserveMiB - largestMiB;
  if (shortMiB <= 0) return { kind: 'room-later' };

  const others = all
    .filter((l) => l.entry.id !== entry.id && l.installed && !l.stopped)
    .map((l) => l.entry)
    .sort((a, b) => b.reserveMiB - a.reserveMiB);
  const one = others.findLast((e) => e.reserveMiB >= shortMiB);
  const picked: typeof others = [];
  let freedMiB = 0;
  for (const other of one ? [one] : others) {
    if (freedMiB >= shortMiB) break;
    picked.push(other);
    freedMiB += other.reserveMiB;
  }
  if (freedMiB < shortMiB) return { kind: 'wont-fit', others: others.length > 0 };
  return {
    kind: 'turn-off',
    names: picked.map((e) => e.name),
    reserveMiB: freedMiB,
    thenRoom: facts.usedMiB - freedMiB + entry.reserveMiB > facts.engineMiB,
  };
}
