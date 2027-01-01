import { engineSizeMiB } from './engineSizing';

/** An engine this much larger than it needs to be is worth a restart (ADR 0055 §4). */
const GIVE_BACK_MIN_MIB = 2048;

/**
 * What the ready shell's card shows: memory to give back, or why the last try didn't work. Null
 * is no card.
 */
export type GiveBackView = { kind: 'offer'; mib: number } | { kind: 'problem'; message: string } | null;

/**
 * How much memory the engine would give back at the size ADR 0055 §1 gives for what is reserved
 * now, or 0 when that is under {@link GIVE_BACK_MIN_MIB}.
 */
export function giveBackMiB(engineMiB: number, hostMiB: number, reserved: Record<string, number>): number {
  const extrasMiB = Object.values(reserved).reduce((sum, mib) => sum + mib, 0);
  const excess = engineMiB - engineSizeMiB(hostMiB, extrasMiB);
  return excess >= GIVE_BACK_MIN_MIB ? excess : 0;
}

/** `3 GB`, or `2.5 GB` when it isn't whole. */
export function wholeGB(mib: number): string {
  return `${Math.round((mib / 1024) * 10) / 10} GB`;
}
