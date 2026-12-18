/**
 * How long the cleanup pass waits for acts that outlived their step's timeout before the always
 * steps run, so a late act's result is in place for the cleanup that undoes it.
 */
export const LATE_ACT_CAP_MS = 300_000;

/**
 * The least time a host gives an action, from its arguments; null for an action with no floor.
 * A host supplies its own through `PackageVocabulary.timeoutFloor`.
 */
export type TimeoutFloor = (action: string, args: Record<string, unknown>) => number | null;
