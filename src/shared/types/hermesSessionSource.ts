/** Human-facing label for a gateway session source. */
export function hermesSessionSourceLabel(source?: string | null): string | null {
  const raw = (source ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'webui') return 'WebUI';
  if (raw === 'boundary' || raw === 'tui' || raw === 'cli' || raw === 'desktop') {
    return 'App';
  }
  if (raw === 'api_server' || raw === 'api-server') return 'API';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * Whether a gateway session came from a cron job. Hermes refuses a typed turn in one (error
 * 4087, stack v0.3.19, CR 0033 R2), so Boundary shows it read-only.
 */
export function isCronSessionSource(source?: string | null): boolean {
  return (source ?? '').trim().toLowerCase() === 'cron';
}
