/**
 * Providers with a real adapter. Every other catalog provider runs on a scripted dev stand-in, so
 * it comes only from the bundled catalog and is never published.
 */
export const LIVE_ADAPTER_IDS: ReadonlySet<string> = new Set(['near', 'prem', 'tinfoil', 'privatemode', 'venice']);
