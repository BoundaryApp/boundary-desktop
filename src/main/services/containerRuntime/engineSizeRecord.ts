/**
 * What the bundled engine was last sized for, and a size it must not go under, for this process
 * only (ADR 0055 §4–5). It imports nothing, so the runtime resolver and the add-ons can both use it.
 */
let counted: readonly string[] | null = null;
let floorMiB = 0;

/** Records the add-ons whose reservations are counted now. */
export function recordCountedReservations(ids: readonly string[]): void {
  counted = [...ids];
}

/** The add-ons counted last, or null while Boundary hasn't sized an engine. */
export function countedReservations(): readonly string[] | null {
  return counted;
}

/**
 * Keeps the engine at `mib` or more until Boundary quits, after a start at a smaller size failed.
 * 0 lets it shrink again.
 */
export function holdEngineFloor(mib: number): void {
  floorMiB = mib;
}

export function heldEngineFloorMiB(): number {
  return floorMiB;
}

/** @internal Vitest only. */
export function resetEngineSizeRecordForTests(): void {
  counted = null;
  floorMiB = 0;
}
