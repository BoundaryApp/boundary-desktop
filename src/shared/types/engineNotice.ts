/** Something about this computer's container engine the user should know once the stack is up. */
export type EngineNotice =
  /** An upgrade of the bundled engine that didn't happen; the next launch tries again. */
  | { kind: 'engine-offline' | 'engine-skipped' | 'engine-failed' }
  | { kind: 'engine-low-disk'; neededBytes: number }
  /** The upgraded engine didn't work, so the earlier one is back. */
  | { kind: 'engine-undone' }
  /** The user's own Docker is older than the stack needs. */
  | { kind: 'docker-old' | 'compose-old'; found: string; needed: string };
