const DURATION = /^(\d+)(ms|s|m)$/;
const UNITS = { ms: 1, s: 1000, m: 60_000 } as const;

/** `"500ms"`, `"10s"` and `"2m"` become milliseconds; anything else is null. */
export function parseDuration(text: string): number | null {
  const m = DURATION.exec(text);
  return m ? Number(m[1]) * UNITS[m[2] as keyof typeof UNITS] : null;
}
