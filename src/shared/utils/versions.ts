/** The numbers a version starts with: `v25.0.3-desktop.1` is `[25, 0, 3]`. Null when there are none. */
function versionNumbers(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/**
 * True when `version` is at least `min`. A version that doesn't parse passes: callers only refuse
 * one they know is too old.
 */
export function versionAtLeast(version: string, min: string): boolean {
  const have = versionNumbers(version);
  const need = versionNumbers(min);
  if (!have || !need) return true;
  for (let i = 0; i < 3; i += 1) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

/** Below 0 when `a` has an older major.minor than `b`, 0 when they match. Throws when either doesn't parse. */
export function compareMajorMinor(a: string, b: string): number {
  const left = versionNumbers(a);
  const right = versionNumbers(b);
  if (!left || !right) throw new Error(`Not a version: ${left ? b : a}`);
  return left[0] - right[0] || left[1] - right[1];
}
