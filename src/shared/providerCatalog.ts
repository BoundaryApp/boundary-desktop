/**
 * Inference providers Boundary can sign a person up with and connect as a slot of their own.
 * Each entry's slot id is `provider:<id>`, which is stored in slots, chains, pins and overrides,
 * so an id never changes once shipped. Values for an entry come from the provider's public API
 * docs, with the page and date read in a comment beside them.
 */

export type CatalogProviderId = 'huggingface';
export type CatalogSlotId = `provider:${CatalogProviderId}`;
export type VerificationKind = 'none' | 'email-code' | 'email-link';
export type KnownStop = 'captcha' | 'phone' | 'payment' | 'third-party-sign-in-only';

export interface CatalogEntry {
  id: CatalogProviderId;
  displayName: string;
  /** One line for the Inference screen. */
  summary: string;
  signup: {
    url: string;
    identity: 'email-password' | 'third-party-only';
    profileFields: string[];
    verification: VerificationKind;
    mailHints?: { from?: string; subjectWords?: string[] };
  };
  apiKey: { pageUrl: string; hints: string[]; envName: string };
  connection: { baseUrl: string; authScheme: 'bearer'; modelsPath: string; defaultModel: string };
  knownStops: KnownStop[];
  /** Set from a real run. An entry without it shows as untried. */
  verified?: { date: string; outcome: 'passed' | 'stopped'; note?: string };
}

export const PROVIDER_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'huggingface',
    displayName: 'Hugging Face',
    // Pricing page (https://huggingface.co/docs/inference-providers/pricing, read 2026-11-24):
    // free accounts get no monthly credits and buy credits to use the API; PRO gets $2.00 a month.
    summary: 'Open models from several hosts through one token. Free accounts buy credits to use it.',
    signup: {
      // The docs read on 2026-11-24 (inference-providers index, hub index, security-tokens) link
      // no sign-up page. This URL is not from those docs; check it against a Hugging Face docs
      // page before the first run. The page was not opened.
      url: 'https://huggingface.co/join',
      identity: 'email-password',
      // Untried: the form's fields are not documented.
      profileFields: ['email', 'password'],
      // Untried: verification is not documented. Assumed to be an emailed link until a run shows it.
      verification: 'email-link',
      mailHints: { from: 'huggingface.co' },
    },
    apiKey: {
      // Inference Providers index, "Authentication" (https://huggingface.co/docs/inference-providers/index,
      // read 2026-11-24): a fine-grained token with "Make calls to Inference Providers".
      pageUrl: 'https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained',
      // Security tokens guide (https://huggingface.co/docs/hub/security-tokens, read 2026-11-24):
      // "New token" button on the Access Tokens tab.
      hints: ['Access Tokens', 'New token', 'fine-grained', 'Make calls to Inference Providers'],
      // HF_TOKEN is the variable name in the docs' OpenAI-client examples (index page, 2026-11-24).
      envName: 'HF_TOKEN',
    },
    connection: {
      // OpenAI-compatible router: base_url in the index page's OpenAI client example (2026-11-24).
      baseUrl: 'https://router.huggingface.co/v1',
      authScheme: 'bearer',
      // Index page, "Model Listing": GET /v1/models (2026-11-24).
      modelsPath: '/models',
      // The docs name no default model. This is the model the index page's OpenAI-compatible
      // examples use (2026-11-24), without the ":fastest" policy suffix.
      defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    },
    // Untried: neither the docs nor a run say. Payment is listed because free accounts buy
    // credits before the API works (pricing page, 2026-11-24).
    knownStops: ['payment'],
  },
];

const BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(PROVIDER_CATALOG.map((e) => [e.id, e]));

const SLOT_PREFIX = 'provider:';

export function catalogEntry(id: string): CatalogEntry | undefined {
  return BY_ID.get(id);
}

export function catalogSlotId(id: CatalogProviderId): CatalogSlotId {
  return `${SLOT_PREFIX}${id}`;
}

/** Takes `unknown` because slots arrive from IPC and stored documents. */
export function catalogEntryForSlot(slot: unknown): CatalogEntry | undefined {
  return typeof slot === 'string' && slot.startsWith(SLOT_PREFIX)
    ? BY_ID.get(slot.slice(SLOT_PREFIX.length))
    : undefined;
}

const ID_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]+$/;

function isHttps(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Human-readable problems with a catalog; an empty list means it is valid. */
export function catalogProblems(entries: readonly CatalogEntry[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const envNames = new Set<string>();
  for (const entry of entries) {
    const who = `entry "${entry.id}"`;
    if (!ID_PATTERN.test(entry.id)) problems.push(`${who}: invalid id`);
    if (ids.has(entry.id)) problems.push(`${who}: duplicate id`);
    ids.add(entry.id);
    if (!isHttps(entry.connection.baseUrl)) problems.push(`${who}: baseUrl must be an https URL`);
    if (!isHttps(entry.signup.url)) problems.push(`${who}: signup.url must be an https URL`);
    if (!isHttps(entry.apiKey.pageUrl)) problems.push(`${who}: apiKey.pageUrl must be an https URL`);
    const env = entry.apiKey.envName;
    if (!ENV_PATTERN.test(env)) problems.push(`${who}: invalid envName`);
    if (envNames.has(env)) problems.push(`${who}: duplicate envName`);
    envNames.add(env);
    if (entry.connection.authScheme !== 'bearer') problems.push(`${who}: authScheme must be bearer`);
    if ('extraHeaders' in entry.connection) {
      problems.push(`${who}: extraHeaders is not supported on a catalog connection`);
    }
  }
  return problems;
}
