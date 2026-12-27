/** Where the route puts a key on a forwarded request (ADR 0082 §2). */
export type KeyPlacement =
  | { kind: 'bearer' }
  | { kind: 'header'; name: string }
  | { kind: 'query'; name: string };

/** A key Boundary holds, as Settings lists it. Never carries the key or its placeholder. */
export interface IntegrationKeySummary {
  name: string;
  host: string;
  placement: KeyPlacement;
  /** The agent whose chat asked for it, when known. */
  agent: string | null;
  savedAt: string;
}

/** What the bridge needs to forward a request: main-process and bridge only. */
export interface IntegrationKeyBinding extends Pick<IntegrationKeySummary, 'name' | 'host' | 'placement'> {
  placeholder: string;
  key: string;
}
