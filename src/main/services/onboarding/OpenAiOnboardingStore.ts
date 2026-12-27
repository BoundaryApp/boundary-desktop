import Store from 'electron-store';
import { appFirstModel } from '../../../shared/appFirstEntry';
import { LOCAL_LLM_CAPABILITIES } from '../../../shared/llmConnectionDefaults';
import type {
  InferenceProvidersStatus,
  InferenceStatusResult,
  InferenceSlotId,
  LlmConnectionCapabilities,
  LlmSlotHealth,
  LlmSlotStatus,
  LocalLlmRuntime,
  PendingProviderSetup,
  SaveLlmConnectionInput,
  SaveLlmConnectionResult,
  SaveOpenAiConfigResult,
  ClearOpenAiConfigResult,
  UpdateLlmModelResult,
} from '../../../shared/types/onboarding';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import type { ChainSlots } from '../inference/appInferenceChoice';
import {
  decryptFromBase64,
  encryptToBase64,
  isOsEncryptionAvailable,
  tryDecryptFromBase64,
} from '../secrets/osEncryption';
import { secretPreview } from '../secrets/secretPreview';
import { dummyApiKeyForLocalLlm } from './LocalLlmDiscovery';
import { notifyConnectionSaved } from './onboardingExtensions';
import { isLoopbackUrl, isOpenRouterUrl, sameEndpoint } from '../../../shared/utils/endpointUrl';
import { isStoredSlotId, storedSlotIds } from '../../../shared/inferenceSlots';
import { errorText } from '../../../shared/utils/errorText';

const INFERENCE_SCHEMA_VERSION = 2;

export interface StoredConnection {
  endpointUrl: string;
  encryptedApiKey: string;
  modelId?: string;
  provider?: string;
  providerDisplayName?: string;
  authScheme?: 'bearer' | 'api-key';
  capabilities?: LlmConnectionCapabilities;
  extraHeaders?: Record<string, string>;
  lastSeenAt?: string;
}

/**
 * Keyed by slot id. A document can hold a `provider:` id the catalog no longer lists; reads skip
 * it (ADR 0074 §9). Its connection stays on disk through other saves, and the IPC handlers refuse
 * its id, so nothing in the app clears it. Its key is still listed by `storedApiKeys` for masking.
 */
type InferenceSlots = Partial<Record<InferenceSlotId, StoredConnection>>;

interface OpenAiOnboardingStoreShape {
  schemaVersion?: number;
  slots?: InferenceSlots;
  appDefault?: InferenceSlotId | null;
  /**
   * The model the app's first entry names on the `appDefault` slot. Absent means the slot's own
   * model. Set and cleared with `appDefault`.
   */
  appDefaultModel?: string;
  /** A shared model as the app default; `appDefault` is null while it is set (ADR 0036). */
  appSharedModel?: InferenceChainEntry;
  /** Slot entries tried after the app default (ADR 0033). Peer entries arrive with Circles. */
  appFallbacks?: InferenceChainEntry[];
  pendingProviderSetup?: PendingProviderSetup;
  /** OpenRouter's connection while disconnected. Outside `slots`, so nothing sends with it. */
  savedOpenRouterConnection?: StoredConnection;
  endpointUrl?: string;
  encryptedApiKey?: string;
  modelId?: string;
  provider?: string;
  providerDisplayName?: string;
  authScheme?: 'bearer' | 'api-key';
  capabilities?: LlmConnectionCapabilities;
  extraHeaders?: Record<string, string>;
}

const store = new Store<OpenAiOnboardingStoreShape>({
  name: 'openai-onboarding',
  // conf writes the defaults back on every write, so the v1 root keys (read once by the migration)
  // must not be among them, or clearing them would put them straight back.
  defaults: {
    slots: {},
    appDefault: null,
  },
});

/** Stored for a manually added local server saved without a key. */
const LOCAL_SERVER_PLACEHOLDER_API_KEY = 'local';

const ephemeralHealth = new Map<InferenceSlotId, LlmSlotHealth>();

function normalizeEndpointUrl(value: string): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid OpenAI-compatible endpoint URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Endpoint URL must start with http:// or https://.');
  }

  return parsed.toString().replace(/\/$/, '');
}

function requireApiKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('Enter an API key.');
  }
  return trimmed;
}

function requireModelId(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error('Select a model.');
  }
  return trimmed;
}

function deleteStoreKey(key: keyof OpenAiOnboardingStoreShape): void {
  store.delete(key);
}

/**
 * Run a change to the connections and report it with the status after it. A thrown error becomes
 * the result's error. With `needsEncryption`, nothing runs while OS encryption is unavailable.
 */
async function withStatus(
  { needsEncryption = false }: { needsEncryption?: boolean },
  change: () => Promise<void>
): Promise<InferenceStatusResult> {
  if (needsEncryption && !(await isOsEncryptionAvailable())) {
    return {
      success: false,
      error: 'OS encryption is not available for storing API keys.',
      status: await getOpenAiOnboardingStatus(),
    };
  }
  try {
    await change();
    return { success: true, status: await getOpenAiOnboardingStatus() };
  } catch (error) {
    return {
      success: false,
      error: errorText(error),
      status: await getOpenAiOnboardingStatus(),
    };
  }
}

/** Kept for the deploy experiment, which still imports it; Boundary code calls isOsEncryptionAvailable. */
export function isOpenAiConfigEncryptionAvailable(): Promise<boolean> {
  return isOsEncryptionAvailable();
}

export function classifyInferenceSlot(input: {
  provider?: string;
  capabilities?: LlmConnectionCapabilities;
  endpointUrl?: string;
}): InferenceSlotId {
  const provider = input.provider ?? '';
  const kind = input.capabilities?.kind;
  if (provider === 'openrouter' || kind === 'oauth' || isOpenRouterUrl(input.endpointUrl)) {
    return 'openrouter';
  }
  if (
    provider === 'ollama' ||
    provider === 'lmstudio' ||
    provider === 'local-manual' ||
    kind === 'local-llm' ||
    isLoopbackUrl(input.endpointUrl)
  ) {
    return 'local';
  }
  return 'infrastructure';
}

function readSlots(): InferenceSlots {
  migrateOnce();
  return { ...(store.get('slots') ?? {}) };
}

/** A slot's connection, or undefined for an id the store doesn't keep (ADR 0074 §9). */
function slotConnection(slots: InferenceSlots, slot: InferenceSlotId): StoredConnection | undefined {
  return isStoredSlotId(slot) ? slots[slot] : undefined;
}

function writeSlots(slots: InferenceSlots): void {
  migrateOnce();
  store.set('slots', slots);
}

function writeSlot(slot: InferenceSlotId, connection: StoredConnection): void {
  const slots = readSlots();
  slots[slot] = connection;
  writeSlots(slots);
}

function removeSlot(slot: InferenceSlotId): void {
  const slots = readSlots();
  delete slots[slot];
  writeSlots(slots);
  ephemeralHealth.delete(slot);
}

/**
 * Reads and writes of the app inference choice, each on the migrated document. appInferenceChoice
 * owns the rules for it.
 */
export const appChoiceStorage = {
  // An id that left the catalog reads as no default (ADR 0074 §9).
  appDefault: (): InferenceSlotId | null => {
    migrateOnce();
    const slot = store.get('appDefault');
    return isStoredSlotId(slot) ? slot : null;
  },
  appDefaultModel: (): string | null => {
    migrateOnce();
    return store.get('appDefaultModel')?.trim() || null;
  },
  /** Every change of the default slot sets or clears its model, so a model never moves to another slot. */
  setAppDefault: (slot: InferenceSlotId | null, modelId?: string | null): void => {
    migrateOnce();
    store.set('appDefault', slot);
    const model = slot ? modelId?.trim() : '';
    if (model) store.set('appDefaultModel', model);
    else deleteStoreKey('appDefaultModel');
  },
  shared: (): InferenceChainEntry | null => {
    migrateOnce();
    return store.get('appSharedModel') ?? null;
  },
  setShared: (entry: InferenceChainEntry | null): void => {
    migrateOnce();
    if (entry) store.set('appSharedModel', entry);
    else deleteStoreKey('appSharedModel');
  },
  fallbacks: (): InferenceChainEntry[] => {
    migrateOnce();
    return store.get('appFallbacks') ?? [];
  },
  setFallbacks: (entries: InferenceChainEntry[]): void => {
    migrateOnce();
    store.set('appFallbacks', entries);
  },
};

/** The slots as the chain rules see them, read once. */
export function storedChainSlots(): ChainSlots {
  const slots = readSlots();
  return {
    modelId: (slot) => slotConnection(slots, slot)?.modelId?.trim() || undefined,
    configured: (slot) => slotIsConfigured(slotConnection(slots, slot)),
  };
}

/**
 * True when the slot already holds an endpoint and a stored key, read without decrypting it.
 * Saving to the slot would replace that key, whether or not it still decrypts.
 */
export function slotHasStoredKey(slot: InferenceSlotId): boolean {
  const connection = slotConnection(readSlots(), slot);
  return Boolean(connection?.endpointUrl && connection.encryptedApiKey);
}

/**
 * Store a re-encrypted key wherever the old ciphertext is kept: every slot, including one whose
 * provider id left the catalog, and OpenRouter's saved connection.
 */
function replaceStoredCiphertext(from: string, to: string): void {
  const slots = readSlots() as Record<string, StoredConnection | undefined>;
  let slotsChanged = false;
  for (const [slot, connection] of Object.entries(slots)) {
    if (connection?.encryptedApiKey !== from) continue;
    slots[slot] = { ...connection, encryptedApiKey: to };
    slotsChanged = true;
  }
  if (slotsChanged) writeSlots(slots as InferenceSlots);

  const saved = store.get('savedOpenRouterConnection');
  if (saved?.encryptedApiKey === from) {
    store.set('savedOpenRouterConnection', { ...saved, encryptedApiKey: to });
  }
}

/**
 * The stored key in plain text, or null when it is missing, encryption is unavailable or it
 * doesn't decrypt. A caller that has already checked encryption passes the result, so the
 * check isn't repeated for every key.
 */
async function decryptApiKey(
  encrypted: string | undefined,
  encryptionAvailable?: boolean
): Promise<string | null> {
  if (!encrypted) return null;
  const onReEncrypted = (reEncrypted: string) => replaceStoredCiphertext(encrypted, reEncrypted);
  if (encryptionAvailable === undefined) return tryDecryptFromBase64(encrypted, onReEncrypted);
  if (!encryptionAvailable) return null;
  return decryptFromBase64(encrypted, onReEncrypted).catch((): null => null);
}

function v1ConnectionFromRoot(): StoredConnection | null {
  const endpointUrl = store.get('endpointUrl') ?? '';
  const encryptedApiKey = store.get('encryptedApiKey') ?? '';
  if (!endpointUrl || !encryptedApiKey) return null;
  return {
    endpointUrl,
    encryptedApiKey,
    modelId: store.get('modelId'),
    provider: store.get('provider') || undefined,
    providerDisplayName: store.get('providerDisplayName'),
    authScheme: store.get('authScheme') ?? 'bearer',
    capabilities: store.get('capabilities'),
    extraHeaders: store.get('extraHeaders'),
  };
}

function clearV1RootKeys(): void {
  deleteStoreKey('endpointUrl');
  deleteStoreKey('encryptedApiKey');
  deleteStoreKey('modelId');
  deleteStoreKey('provider');
  deleteStoreKey('providerDisplayName');
  deleteStoreKey('capabilities');
  deleteStoreKey('extraHeaders');
  deleteStoreKey('authScheme');
}

/** Set once this process has seen a v2 document, so later reads skip the check. */
let migrated = false;

/**
 * Bring a v1 document (one connection at the root) to v2 (slots keyed by id). The migration is
 * lazy: readSlots, writeSlots and every appChoiceStorage accessor call it, so no caller sees or
 * writes over v1 data. It writes the store only when the document is still v1.
 */
function migrateOnce(): void {
  if (migrated) return;
  // Raw store calls only from here on: the accessors call this function.
  if (store.get('schemaVersion') === INFERENCE_SCHEMA_VERSION) {
    migrated = true;
    return;
  }

  const existingSlots = store.get('slots');
  const v1 = v1ConnectionFromRoot();
  if (v1 && (!existingSlots || Object.keys(existingSlots).length === 0)) {
    const slot = classifyInferenceSlot(v1);
    store.set('slots', { [slot]: v1 });
    store.set('appDefault', slot);
  } else if (!existingSlots) {
    store.set('slots', {});
    if (store.get('appDefault') === undefined) {
      store.set('appDefault', null);
    }
  } else if (store.get('appDefault') === undefined) {
    store.set('appDefault', null);
  }

  store.set('schemaVersion', INFERENCE_SCHEMA_VERSION);
  clearV1RootKeys();
  migrated = true;
}

/**
 * Whether a slot can serve: an endpoint, a model and its key already decrypted. A key only
 * decrypts while OS encryption is available, so a non-null key covers that check too.
 */
function slotConfiguredWithKey(
  connection: StoredConnection | undefined,
  apiKey: string | null
): boolean {
  return Boolean(connection?.endpointUrl && apiKey && connection.modelId?.trim());
}

async function slotIsConfigured(
  connection: StoredConnection | undefined,
  encryptionAvailable?: boolean
): Promise<boolean> {
  if (!connection?.endpointUrl) return false;
  const apiKey = await decryptApiKey(connection.encryptedApiKey, encryptionAvailable);
  return slotConfiguredWithKey(connection, apiKey);
}

async function buildSlotStatus(
  connection: StoredConnection | undefined,
  slot: InferenceSlotId,
  encryptionAvailable: boolean
): Promise<LlmSlotStatus | undefined> {
  if (!connection?.endpointUrl && !connection?.encryptedApiKey) {
    return undefined;
  }
  const apiKey = await decryptApiKey(connection.encryptedApiKey, encryptionAvailable);
  return {
    configured: slotConfiguredWithKey(connection, apiKey),
    endpointUrl: connection.endpointUrl || undefined,
    modelId: connection.modelId?.trim() || undefined,
    provider: connection.provider || undefined,
    providerDisplayName: connection.providerDisplayName,
    authScheme: connection.authScheme,
    capabilities: connection.capabilities,
    apiKey: secretPreview(apiKey),
    health: ephemeralHealth.get(slot),
    lastSeenAt: connection.lastSeenAt,
  };
}

export async function getOpenAiOnboardingStatus(): Promise<InferenceProvidersStatus> {
  const slots = readSlots();
  const appDefault = appChoiceStorage.appDefault();
  const encryptionAvailable = await isOsEncryptionAvailable();
  const appSharedModel = appChoiceStorage.shared();
  const appDefaultModel = appChoiceStorage.appDefaultModel();
  const slotIds = storedSlotIds();
  const slotStatuses = await Promise.all(
    slotIds.map((slot) => buildSlotStatus(slots[slot], slot, encryptionAvailable))
  );
  const status: InferenceProvidersStatus = {
    configured: false,
    encryptionAvailable,
    appDefault,
    ...(appDefault && appDefaultModel ? { appDefaultModel } : {}),
    ...(appSharedModel ? { appSharedModel } : {}),
    appFallbacks: appChoiceStorage.fallbacks(),
    slots: {},
  };
  slotIds.forEach((slot, index) => {
    const slotStatus = slotStatuses[index];
    if (slotStatus) {
      status.slots[slot] = slotStatus;
    }
  });
  // A shared model counts even while it can't serve: a send says why, and Settings offers others.
  status.configured =
    Boolean(appSharedModel) || Boolean(appDefault && status.slots[appDefault]?.configured);

  const pending = store.get('pendingProviderSetup');
  if (pending && !status.configured) {
    status.pending = pending;
  }

  const saved = store.get('savedOpenRouterConnection');
  if (saved) {
    status.savedOpenRouterKey = {
      preview: secretPreview(await decryptApiKey(saved.encryptedApiKey, encryptionAvailable)).preview,
      modelId: saved.modelId?.trim() || undefined,
    };
  }
  return status;
}

export async function getSlotApiKey(slot: InferenceSlotId | null): Promise<string | null> {
  if (!slot) return null;
  return decryptApiKey(slotConnection(readSlots(), slot)?.encryptedApiKey);
}

/** Every stored model key, including OpenRouter's while disconnected. For masking only. */
export async function storedApiKeys(): Promise<string[]> {
  const connections = [...Object.values(readSlots()), store.get('savedOpenRouterConnection')];
  // One unreadable key leaves the others in.
  const keys = await Promise.all(
    connections.map((c) => decryptApiKey(c?.encryptedApiKey).catch((): null => null))
  );
  return keys.filter((key): key is string => Boolean(key));
}

export interface LlmConnection {
  endpointUrl: string;
  apiKey: string;
  modelId: string;
  authScheme: 'bearer' | 'api-key';
  provider?: string;
  providerDisplayName?: string;
  capabilities?: LlmConnectionCapabilities;
  extraHeaders?: Record<string, string>;
}

async function materialFromStored(
  connection: StoredConnection | undefined
): Promise<(Omit<LlmConnection, 'modelId'> & { modelId?: string }) | null> {
  if (!connection) return null;
  // The key only decrypts while OS encryption is available, so it needs no second check.
  const apiKey = await decryptApiKey(connection.encryptedApiKey);
  if (!connection.endpointUrl || !apiKey) {
    return null;
  }
  return {
    endpointUrl: connection.endpointUrl,
    apiKey,
    modelId: connection.modelId?.trim() || undefined,
    authScheme: connection.authScheme ?? 'bearer',
    provider: connection.provider || undefined,
    providerDisplayName: connection.providerDisplayName || undefined,
    capabilities: connection.capabilities,
    extraHeaders: connection.extraHeaders,
  };
}

export function getSlotConnectionMaterial(
  slot: InferenceSlotId
): Promise<(Omit<LlmConnection, 'modelId'> & { modelId?: string }) | null> {
  return materialFromStored(slotConnection(readSlots(), slot));
}

/**
 * The stored key, auth scheme and extra headers to reuse for a request. Material only goes to
 * the URL it was saved with: with `slot` and `endpointUrl`, that slot's material when its
 * endpoint matches; with `slot` alone, that slot's material at its own endpoint; with
 * `endpointUrl` alone, the first slot saved for that URL.
 */
export async function storedMaterialFor(input: {
  slot?: InferenceSlotId | null;
  endpointUrl?: string;
}): Promise<(Omit<LlmConnection, 'modelId'> & { modelId?: string }) | null> {
  const { slot, endpointUrl } = input;
  if (slot) {
    const material = await getSlotConnectionMaterial(slot);
    if (!material) return null;
    return endpointUrl === undefined || sameEndpoint(material.endpointUrl, endpointUrl) ? material : null;
  }
  if (endpointUrl === undefined) return null;
  for (const candidate of storedSlotIds()) {
    const material = await getSlotConnectionMaterial(candidate);
    if (material && sameEndpoint(material.endpointUrl, endpointUrl)) return material;
  }
  return null;
}

/** Stored endpoint + key material for the app-default slot, even when model selection is still pending. */
export async function getStoredLlmConnectionMaterial(): Promise<(Omit<LlmConnection, 'modelId'> & {
  modelId?: string;
}) | null> {
  const slot = appChoiceStorage.appDefault();
  if (!slot) return null;
  return getSlotConnectionMaterial(slot);
}

export async function getSlotLlmConnection(slot: InferenceSlotId): Promise<LlmConnection | null> {
  const material = await getSlotConnectionMaterial(slot);
  if (!material?.modelId) return null;
  return {
    endpointUrl: material.endpointUrl,
    apiKey: material.apiKey,
    modelId: material.modelId,
    authScheme: material.authScheme,
    provider: material.provider,
    providerDisplayName: material.providerDisplayName,
    capabilities: material.capabilities,
    extraHeaders: material.extraHeaders,
  };
}

export async function getLlmConnection(): Promise<LlmConnection | null> {
  const slot = appChoiceStorage.appDefault();
  if (!slot) return null;
  const connection = await getSlotLlmConnection(slot);
  return connection && { ...connection, modelId: appFirstModel(appChoiceStorage.appDefaultModel(), connection.modelId) };
}

function assignAppDefaultIfEmpty(slot: InferenceSlotId): void {
  if (!appChoiceStorage.appDefault() && !appChoiceStorage.shared()) {
    appChoiceStorage.setAppDefault(slot);
  }
}

function persistSlotConnection(
  slot: InferenceSlotId,
  input: {
    endpointUrl: string;
    encryptedApiKey: string;
    modelId?: string;
    provider: string;
    providerDisplayName?: string;
    authScheme: 'bearer' | 'api-key';
    capabilities: LlmConnectionCapabilities;
    extraHeaders?: Record<string, string>;
    lastSeenAt?: string;
  },
  options: { makeDefault?: boolean } = {}
): void {
  const saved = slot === 'openrouter' ? store.get('savedOpenRouterConnection') : undefined;
  const existing = readSlots()[slot] ?? saved;
  const connection: StoredConnection = {
    endpointUrl: input.endpointUrl,
    encryptedApiKey: input.encryptedApiKey,
    provider: input.provider,
    providerDisplayName: input.providerDisplayName ?? '',
    authScheme: input.authScheme,
    capabilities: input.capabilities,
  };
  // Signing in again to the same provider and endpoint keeps the model picked earlier.
  const keptModelId =
    existing?.provider === input.provider && sameEndpoint(existing?.endpointUrl, input.endpointUrl)
      ? existing?.modelId
      : undefined;
  if (input.modelId ?? keptModelId) {
    connection.modelId = input.modelId ?? keptModelId;
  }
  if (input.extraHeaders) {
    connection.extraHeaders = input.extraHeaders;
  }
  if (input.lastSeenAt ?? existing?.lastSeenAt) {
    connection.lastSeenAt = input.lastSeenAt ?? existing?.lastSeenAt;
  }
  writeSlot(slot, connection);
  // The new key replaces a key kept by an earlier disconnect.
  if (saved) deleteStoreKey('savedOpenRouterConnection');
  if (options.makeDefault !== false) assignAppDefaultIfEmpty(slot);
  deleteStoreKey('pendingProviderSetup');
  notifyConnectionSaved();
}

/**
 * Persist an OAuth-minted API key immediately after PKCE succeeds.
 * Model selection can happen later without forcing the user to sign in again.
 */
export async function saveOAuthCredentials(input: {
  providerId: string;
  providerDisplayName: string;
  endpointUrl: string;
  apiKey: string;
  authScheme: 'bearer' | 'api-key';
  capabilities: LlmConnectionCapabilities;
  extraHeaders?: Record<string, string>;
}): Promise<SaveLlmConnectionResult> {
  return withStatus({ needsEncryption: true }, async () => {
    const endpointUrl = normalizeEndpointUrl(input.endpointUrl);
    const apiKey = requireApiKey(input.apiKey);
    const encryptedApiKey = await encryptToBase64(apiKey);

    persistSlotConnection('openrouter', {
      endpointUrl,
      encryptedApiKey,
      provider: input.providerId,
      providerDisplayName: input.providerDisplayName,
      authScheme: input.authScheme,
      capabilities: input.capabilities,
      extraHeaders: input.extraHeaders,
    });
  });
}

export async function saveLlmConnection(input: SaveLlmConnectionInput): Promise<SaveLlmConnectionResult> {
  return withStatus({ needsEncryption: true }, async () => {
    const endpointUrl = normalizeEndpointUrl(input.endpointUrl);
    const slot =
      input.slot ??
      classifyInferenceSlot({
        provider: input.provider,
        capabilities: input.capabilities,
        endpointUrl,
      });
    const modelId = requireModelId(input.modelId);
    // Callers pass the slot's stored key themselves when they reuse it (see storedMaterialFor).
    const apiKey = input.apiKey?.trim() ? requireApiKey(input.apiKey) : null;
    // A local server often needs no key; store a placeholder as saveLocalLlmEndpoint does.
    const encryptedApiKey = apiKey
      ? await encryptToBase64(apiKey)
      : slot === 'local' ? await encryptToBase64(LOCAL_SERVER_PLACEHOLDER_API_KEY) : '';
    if (!encryptedApiKey) {
      throw new Error('Enter an API key.');
    }

    persistSlotConnection(slot, {
      endpointUrl,
      encryptedApiKey,
      modelId,
      provider: input.provider,
      providerDisplayName: input.providerDisplayName,
      authScheme: input.authScheme ?? 'bearer',
      capabilities: input.capabilities,
      extraHeaders: input.extraHeaders,
    }, { makeDefault: input.makeDefault });
  });
}

export async function updateLlmModel(modelId: string, slot?: InferenceSlotId): Promise<UpdateLlmModelResult> {
  const target = slot ?? appChoiceStorage.appDefault();
  if (!target) {
    return {
      success: false,
      error: 'No LLM connection is configured.',
      status: await getOpenAiOnboardingStatus(),
    };
  }

  const connection = slotConnection(readSlots(), target);
  if (!connection || connection.capabilities?.modelChangePolicy !== 'selectable') {
    return {
      success: false,
      error: 'Model changes are not allowed for this connection.',
      status: await getOpenAiOnboardingStatus(),
    };
  }

  return withStatus({}, async () => {
    const normalizedModelId = requireModelId(modelId);
    writeSlot(target, { ...connection, modelId: normalizedModelId });
  });
}

export function getPendingProviderSetup(): PendingProviderSetup | undefined {
  return store.get('pendingProviderSetup');
}

export function setPendingProviderSetup(pending: PendingProviderSetup): Promise<InferenceProvidersStatus> {
  store.set('pendingProviderSetup', pending);
  return getOpenAiOnboardingStatus();
}

export function clearPendingProviderSetup(): Promise<InferenceProvidersStatus> {
  deleteStoreKey('pendingProviderSetup');
  return getOpenAiOnboardingStatus();
}

export async function saveLocalLlmEndpoint(input: {
  runtime: LocalLlmRuntime;
  endpointUrl: string;
  modelId: string;
}): Promise<SaveOpenAiConfigResult> {
  return withStatus({ needsEncryption: true }, async () => {
    const endpointUrl = normalizeEndpointUrl(input.endpointUrl);
    const modelId = requireModelId(input.modelId);
    const apiKey = dummyApiKeyForLocalLlm(input.runtime);
    const encryptedApiKey = await encryptToBase64(apiKey);
    const displayName = input.runtime === 'ollama' ? 'Ollama' : 'LM Studio';

    persistSlotConnection('local', {
      endpointUrl,
      encryptedApiKey,
      modelId,
      provider: input.runtime,
      providerDisplayName: displayName,
      authScheme: 'bearer',
      capabilities: LOCAL_LLM_CAPABILITIES,
    });
  });
}

async function nextDefaultAfterClear(cleared: InferenceSlotId): Promise<InferenceSlotId | null> {
  const slots = readSlots();
  const encryptionAvailable = await isOsEncryptionAvailable();
  for (const slot of storedSlotIds()) {
    if (slot !== cleared && (await slotIsConfigured(slots[slot], encryptionAvailable))) {
      return slot;
    }
  }
  return null;
}

export async function clearLlmSlot(slot: InferenceSlotId): Promise<ClearOpenAiConfigResult> {
  return withStatus({}, async () => {
    const wasDefault = appChoiceStorage.appDefault() === slot;
    const connection = readSlots()[slot];
    removeSlot(slot);
    // OpenRouter's key cost the user a sign-in, so disconnecting keeps it for a later reconnect.
    if (slot === 'openrouter' && connection?.encryptedApiKey) {
      store.set('savedOpenRouterConnection', connection);
    }
    if (wasDefault) {
      appChoiceStorage.setAppDefault(await nextDefaultAfterClear(slot));
    }
  });
}

/** Put a disconnected OpenRouter connection back, key and model included, with no sign-in. */
export async function reconnectSavedOpenRouterKey(): Promise<SaveLlmConnectionResult> {
  const saved = store.get('savedOpenRouterConnection');
  if (!saved || !(await decryptApiKey(saved.encryptedApiKey))) {
    return {
      success: false,
      error: 'The saved OpenRouter key can’t be read. Sign in to OpenRouter again.',
      status: await getOpenAiOnboardingStatus(),
    };
  }
  writeSlot('openrouter', saved);
  deleteStoreKey('savedOpenRouterConnection');
  assignAppDefaultIfEmpty('openrouter');
  deleteStoreKey('pendingProviderSetup');
  notifyConnectionSaved();
  return { success: true, status: await getOpenAiOnboardingStatus() };
}

export async function forgetSavedOpenRouterKey(): Promise<ClearOpenAiConfigResult> {
  deleteStoreKey('savedOpenRouterConnection');
  return { success: true, status: await getOpenAiOnboardingStatus() };
}

export async function clearOpenAiConfig(): Promise<ClearOpenAiConfigResult> {
  return withStatus({}, async () => {
    writeSlots({});
    appChoiceStorage.setAppDefault(null);
    deleteStoreKey('appSharedModel');
    deleteStoreKey('pendingProviderSetup');
    deleteStoreKey('savedOpenRouterConnection');
    ephemeralHealth.clear();
  });
}

export function setSlotHealth(slot: InferenceSlotId, health: LlmSlotHealth): void {
  ephemeralHealth.set(slot, health);
}

export function getSlotHealth(slot: InferenceSlotId): LlmSlotHealth | undefined {
  return ephemeralHealth.get(slot);
}

export function markSlotLastSeen(slot: InferenceSlotId, at: string = new Date().toISOString()): void {
  const connection = readSlots()[slot];
  if (!connection) return;
  writeSlot(slot, { ...connection, lastSeenAt: at });
}

export function writeV1DocumentForTesting(input: StoredConnection): void {
  migrated = false;
  store.set('schemaVersion', undefined as never);
  store.set('slots', undefined as never);
  store.set('appDefault', undefined as never);
  store.set('endpointUrl', input.endpointUrl);
  store.set('encryptedApiKey', input.encryptedApiKey);
  if (input.modelId) store.set('modelId', input.modelId);
  if (input.provider) store.set('provider', input.provider);
  if (input.providerDisplayName) store.set('providerDisplayName', input.providerDisplayName);
  store.set('authScheme', input.authScheme ?? 'bearer');
  if (input.capabilities) store.set('capabilities', input.capabilities);
  if (input.extraHeaders) store.set('extraHeaders', input.extraHeaders);
}
