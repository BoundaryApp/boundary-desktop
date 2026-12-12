/**
 * Inference providers Boundary can sign a person up with and connect as a slot of their own.
 * Each entry's slot id is `provider:<id>`, which is stored in slots, chains, pins and overrides,
 * so an id never changes once shipped. Values for an entry come from the provider's public API
 * docs, with the page and date read in a comment beside them.
 */

export type CatalogProviderId = 'huggingface' | 'venice' | 'near';
export type CatalogSlotId = `provider:${CatalogProviderId}`;
export type VerificationKind = 'none' | 'email-code' | 'email-link';
export type KnownStop = 'captcha' | 'phone' | 'payment' | 'third-party-sign-in-only';
/**
 * A required field of the sign-up form. The person gives `email`, `username` and `full-name` on
 * the sheet before Start; `password` is made by `browser_vault create_login`.
 */
export type ProfileField = 'email' | 'password' | 'username' | 'full-name';

export interface CatalogEntry {
  id: CatalogProviderId;
  displayName: string;
  /** One line for the Inference screen. */
  summary: string;
  signup: {
    url: string;
    identity: 'email-password' | 'third-party-only';
    profileFields: ProfileField[];
    verification: VerificationKind;
    mailHints?: { from?: string; subjectWords?: string[] };
    /**
     * Documents a box on the form agrees to. The sheet names them beside Start, so starting the
     * run is the person accepting them, and the recipe tells the agent to tick that box only.
     */
    terms?: { label: string; url: string }[];
  };
  apiKey: { pageUrl: string; hints: string[]; envName: string };
  connection: {
    baseUrl: string;
    authScheme: 'bearer';
    modelsPath: string;
    defaultModel: string;
    /**
     * A dot path into one item of the provider's `/models` reply that is `true` for a model the
     * provider serves confidentially. The slot's model list leaves those out: through this route
     * they would run without Boundary's attestation or encryption.
     */
    confidentialFlag?: string;
    /**
     * When set, a model is confidential if the value at `confidentialFlag` is this exact string,
     * for a provider whose `/models` reply marks its TEE models with a name rather than a boolean.
     */
    confidentialValue?: string;
  };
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
      // From the in-app run on 2026-12-04: /join asks for email and password, then a "Complete
      // your profile" step asks for a username and a full name, has optional avatar, social,
      // homepage and interest fields, and an agreement box for the two documents below.
      profileFields: ['email', 'password', 'username', 'full-name'],
      terms: [
        { label: 'Terms of Service', url: 'https://huggingface.co/terms-of-service' },
        { label: 'Code of Conduct', url: 'https://huggingface.co/code-of-conduct' },
      ],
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
    // Payment is listed because free accounts buy credits before the API works (pricing page,
    // 2026-11-24). The first in-app run (2026-12-02) found https://huggingface.co/join behind a
    // "confirm you are human" check before any form.
    knownStops: ['captcha', 'payment'],
  },
  {
    id: 'venice',
    displayName: 'Venice',
    summary:
      'Open models through an OpenAI-style API, paid with prepaid credits. Use a separate key for Confidential providers.',
    signup: {
      // Venice's docs (getting-started and generating-api-key, read 2026-12-09) link no sign-up
      // page and don't say how accounts are made. This URL, the identity, the fields and the
      // verification are assumptions until a run shows them. The page was not opened.
      url: 'https://venice.ai',
      identity: 'email-password',
      profileFields: ['email', 'password'],
      // The terms URL is the `termsOfService` field of the OpenAPI info on the List Models
      // reference (https://docs.venice.ai/api-reference/endpoint/models/list, read 2026-12-09).
      terms: [{ label: 'Terms of Service', url: 'https://venice.ai/legal/tos' }],
      verification: 'email-link',
      mailHints: { from: 'venice.ai' },
    },
    apiKey: {
      // Generating an API key guide (https://docs.venice.ai/overview/guides/generating-api-key,
      // read 2026-12-09): the API settings page, "Generate New API Key", type "Inference Only".
      pageUrl: 'https://venice.ai/settings/api',
      hints: ['Generate New API Key', 'Inference Only', 'Generate'],
      // Getting started (https://docs.venice.ai/overview/getting-started, read 2026-12-09).
      envName: 'VENICE_API_KEY',
    },
    connection: {
      // Getting started (2026-12-09).
      baseUrl: 'https://api.venice.ai/api/v1',
      authScheme: 'bearer',
      // List Models reference (2026-12-09): without `type` the reply holds text models only.
      modelsPath: '/models',
      // Pricing page (https://docs.venice.ai/overview/pricing, read 2026-12-08): a text model
      // marked Private, not E2EE.
      defaultModel: 'deepseek-v4-1-flash-1017',
      // TEE and E2EE models guide (https://docs.venice.ai/guides/features/tee-e2ee-models,
      // read 2026-12-08): `model_spec.capabilities.supportsE2EE` marks E2EE models.
      confidentialFlag: 'model_spec.capabilities.supportsE2EE',
    },
    // Getting started (2026-12-09): credits are added by card or crypto before the API works.
    knownStops: ['payment'],
  },
  {
    id: 'near',
    displayName: 'NEAR AI Cloud',
    summary:
      'Models from OpenAI, Anthropic, Google and open-weight makers through an OpenAI-style API, paid with prepaid credits. Use a separate key for Confidential providers.',
    signup: {
      // NEAR AI Cloud's quickstart (https://docs.near.ai/cloud/quickstart/, read 2026-12-09) says
      // only "Create your account" at cloud.near.ai. The identity, fields and verification are
      // assumptions until a run shows them, and the docs link no terms. The page was not opened.
      url: 'https://cloud.near.ai',
      identity: 'email-password',
      profileFields: ['email', 'password'],
      verification: 'email-link',
    },
    apiKey: {
      // Quickstart (2026-12-09): buy credits under "Credits", then generate a key under
      // "API Keys". An account holds several keys (the user checked the dashboard, 2026-12-09).
      pageUrl: 'https://cloud.near.ai',
      hints: ['Credits', 'API Keys'],
      // NEAR's model pages (e.g. https://near.ai/models/z-ai/glm-5.3, read 2026-12-09); the
      // homepage example uses NEAR_AI_KEY instead.
      envName: 'NEARAI_API_KEY',
    },
    connection: {
      // Quickstart (2026-12-09).
      baseUrl: 'https://cloud-api.near.ai/v1',
      authScheme: 'bearer',
      modelsPath: '/models',
      // GET /v1/models (read 2026-12-09): owned_by "deepseek", so routed rather than in NEAR's
      // TEEs; tools supported; $0.30 in and $1.20 out per million tokens.
      defaultModel: 'deepseek/deepseek-v4.1-flash',
      // GET /v1/models (2026-12-09) has no boolean marker: `owned_by` is "nearai" for the models
      // NEAR runs in its TEEs, the same test the confidential adapter uses (`runsInNearTee`).
      confidentialFlag: 'owned_by',
      confidentialValue: 'nearai',
    },
    // Quickstart (2026-12-09): credits are bought before the key is made.
    knownStops: ['payment'],
  },
];

/** How to spot a provider's confidential models in its `/models` reply; see `confidentialMarker`. */
export interface ConfidentialMarker {
  /** A dot path into one raw `/models` item. */
  path: string;
  /** The string that marks a confidential model there; without it, `true` does. */
  value?: string;
}

/** The hide rule from an entry's `confidentialFlag` and `confidentialValue`, if it has one. */
export function confidentialMarker(entry: CatalogEntry | undefined): ConfidentialMarker | undefined {
  const path = entry?.connection.confidentialFlag;
  if (path === undefined) return undefined;
  const value = entry?.connection.confidentialValue;
  return value === undefined ? { path } : { path, value };
}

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
const FLAG_PATTERN = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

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
    for (const doc of entry.signup.terms ?? []) {
      if (!isHttps(doc.url)) problems.push(`${who}: terms "${doc.label}" must be an https URL`);
    }
    const env = entry.apiKey.envName;
    if (!ENV_PATTERN.test(env)) problems.push(`${who}: invalid envName`);
    if (envNames.has(env)) problems.push(`${who}: duplicate envName`);
    envNames.add(env);
    if (entry.connection.authScheme !== 'bearer') problems.push(`${who}: authScheme must be bearer`);
    const flag = entry.connection.confidentialFlag;
    if (flag !== undefined && !FLAG_PATTERN.test(flag)) problems.push(`${who}: confidentialFlag must be a dot path`);
    if (entry.connection.confidentialValue !== undefined && flag === undefined) {
      problems.push(`${who}: confidentialValue needs a confidentialFlag`);
    }
    if ('extraHeaders' in entry.connection) {
      problems.push(`${who}: extraHeaders is not supported on a catalog connection`);
    }
  }
  return problems;
}
