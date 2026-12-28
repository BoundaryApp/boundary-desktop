/**
 * Confidential providers and pools (ADR 0047): Boundary's signed provider catalog, the user's
 * pool settings and the turn a cost estimate assumes.
 */

/** What Boundary's adapter checks on the user's Mac (ADR 0047 §6). A is highest. */
export type TrustLevel = 'A' | 'B' | 'C';

/**
 * Why a hardware check found a provider below its catalog level. `unreviewed-release`: Privatemode
 * runs a release whose manifest the catalog doesn't pin, on hardware settings it does pin.
 */
export type LevelCapReason = 'unreviewed-release';

/** Why a chat's pool moved to the provider that served it (ADR 0047 §8). */
export type PoolMoveReason =
  | 'new-session'
  /** The provider's check found it below the request's floor (a release Boundary hasn't reviewed). */
  | 'below-level'
  | 'rate-limited'
  | 'no-balance'
  | 'bad-key'
  | 'unreachable'
  | 'attestation-failed'
  | 'server'
  | 'stopped-serving';

/** Weight precision a provider serves a model at. Higher keeps more of the model's quality. */
export type Precision = 'bf16' | 'fp8' | 'fp4';

export type InputType = 'text' | 'image' | 'video' | 'audio';

/** USD per million tokens. A null cached price means no cache discount. */
export interface ModelPrice {
  inputPerM: number;
  cachedInputPerM: number | null;
  outputPerM: number;
}

/** A price that applies until `until` (ISO date-time), over the fields it names. */
export interface PricePromo {
  price: Partial<ModelPrice>;
  until: string;
}

/** One provider's copy of a canonical model. */
export interface CatalogOffer {
  providerModelId: string;
  /** Null when the provider doesn't state it. */
  precision: Precision | null;
  contextLength: number;
  inputTypes: InputType[];
  /** Null when the provider reports prices through its own API instead. */
  price: ModelPrice | null;
  promo?: PricePromo;
}

export interface CatalogProvider {
  id: string;
  name: string;
  level: TrustLevel;
  /** Why the provider has its level, including facts outside the levels (ADR 0047 §6). */
  levelReason: string;
  keyUrl: string;
  billing: string;
  /** Something to know before adding it, shown on the key step and in its details. */
  note?: string;
  /** Where its hardware runs, when the list says. */
  runsIn?: string;
  /**
   * SHA-256 (lowercase hex) of each attestation manifest the adapter may accept, over the exact
   * bytes the provider serves. Set for providers whose reference values come from a manifest
   * Boundary fetches (Privatemode); the adapter refuses any other manifest.
   */
  manifestSha256?: string[];
  /**
   * Lowercase hex SHA-256 digests of the hardware settings in a manifest (its reference values
   * without the code measurements). A manifest whose full digest isn't in `manifestSha256` but
   * whose hardware digest is here is used at level B: a release Boundary hasn't reviewed, on
   * hardware settings it has. Only with `manifestSha256`.
   */
  hardwareSha256?: string[];
  /** Keyed by canonical model id. */
  offers: Record<string, CatalogOffer>;
}

export interface CanonicalModel {
  id: string;
  name: string;
  /**
   * Ids other routes (OpenRouter, a catalog slot, a local runtime, a member) use for the same
   * weights, matched exactly (ADR 0083 decision 4). They only group routes in Inference: rankings,
   * exclusions and stored stacks use `id`.
   */
  aliases?: string[];
}

export interface ConfidentialCatalog {
  format: 1;
  publishedAt: string;
  models: CanonicalModel[];
  providers: CatalogProvider[];
}

export interface PoolSettings {
  chatFloor: TrustLevel;
  privateFloor: TrustLevel;
  lowestPrecision: Precision;
  allowUnstatedPrecision: boolean;
  preferOneProvider: boolean;
  preferThresholdPercent: 10 | 20 | 50;
  /**
   * Provider ids the router skips for one model, by canonical model id (ADR 0083 decision 3).
   * Missing, or a model without a list, means none.
   */
  excludedProviders?: Record<string, string[]>;
}

/** The providers excluded for `modelId` in Pool settings. */
export function excludedFor(settings: Pick<PoolSettings, 'excludedProviders'>, modelId: string): readonly string[] {
  return settings.excludedProviders?.[modelId] ?? [];
}

/**
 * Pool settings with `providerId` excluded for `modelId`, or included again. A model whose list
 * empties is dropped, so included-everywhere looks like a file that never had the field.
 */
export function withExclusion(settings: PoolSettings, modelId: string, providerId: string, excluded: boolean): PoolSettings {
  const others = excludedFor(settings, modelId).filter((id) => id !== providerId);
  const list = excluded ? [...others, providerId] : others;
  const { [modelId]: _old, ...rest } = settings.excludedProviders ?? {};
  const map = list.length > 0 ? { ...rest, [modelId]: list } : rest;
  const { excludedProviders: _map, ...base } = settings;
  return Object.keys(map).length > 0 ? { ...base, excludedProviders: map } : base;
}

export const DEFAULT_POOL_SETTINGS: PoolSettings = {
  chatFloor: 'B',
  privateFloor: 'A',
  lowestPrecision: 'fp8',
  allowUnstatedPrecision: true,
  preferOneProvider: false,
  preferThresholdPercent: 20,
};

/** The tokens one turn sends and receives, for a cost estimate. */
export interface TurnProfile {
  inputTokens: number;
  /** Share of input tokens served from the provider's cache, 0 to 1. */
  cachedShare: number;
  outputTokens: number;
}

/** A typical agent turn before a session has usage of its own (confidential inference spec decision 6). */
export const DEFAULT_TURN_PROFILE: TurnProfile = { inputTokens: 75_000, cachedShare: 0.6, outputTokens: 2_500 };

const LEVEL_RANK: Record<TrustLevel, number> = { A: 3, B: 2, C: 1 };
const PRECISION_RANK: Record<Precision, number> = { bf16: 3, fp8: 2, fp4: 1 };

/** True when `level` is `floor` or higher. */
export function meetsLevel(level: TrustLevel, floor: TrustLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[floor];
}

/**
 * The lowest provider level a private project's pool requests may reach: B when the project
 * allows level B (confidential inference spec decision 10), else Pool settings' private minimum.
 */
export function projectConfidentialFloor(
  pin: import('./inference').ProjectInferencePin | undefined,
  settings: PoolSettings
): TrustLevel {
  return pin?.allowConfidentialLevelB === true ? 'B' : settings.privateFloor;
}

/** True when `precision` is `lowest` or higher. */
export function meetsPrecision(precision: Precision, lowest: Precision): boolean {
  return PRECISION_RANK[precision] >= PRECISION_RANK[lowest];
}
