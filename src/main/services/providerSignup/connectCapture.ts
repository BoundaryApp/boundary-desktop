import { catalogSlotId, type CatalogEntry } from '../../../shared/providerCatalog';
import { MANUAL_LLM_CAPABILITIES } from '../../../shared/llmConnectionDefaults';
import type {
  InferenceSlotId,
  LlmSlotHealth,
  ProbeSlotHealthResult,
  SaveLlmConnectionInput,
  SaveLlmConnectionResult,
} from '../../../shared/types/onboarding';
import { gatewayErrorText } from '../assistant/hermes/gatewayErrorText';
import { JSON_RPC_METHOD_NOT_FOUND, JsonRpcGatewayError } from '../assistant/hermes/vendor/json-rpc-channel';
import { redactSecrets } from '../secrets/redact';
import { errorText } from '../../../shared/utils/errorText';
import { APP_NAME } from '../../../shared/buildIdentity';

export interface ConnectCaptureDeps {
  /** Only `id`: Hermes refuses unknown keys (4000), and the sign-up chat runs on the default profile, which holds the capture. */
  take(params: { id: string }): Promise<unknown>;
  save(input: SaveLlmConnectionInput): Promise<SaveLlmConnectionResult>;
  probe(slot: InferenceSlotId): Promise<ProbeSlotHealthResult>;
  delay(ms: number): Promise<void>;
}

/**
 * Waits between takes while Hermes writes the capture: it writes only after the approve answer
 * arrives (stack v0.3.18), so the first take can find nothing. Five attempts, about 3.75 s.
 */
const RETRY_DELAYS_MS = [250, 500, 1000, 2000];

/** Hermes's error code for an unknown, taken, expired or failed capture. */
const CAPTURE_ERROR = 5095;
const NOT_STORED_YET = 'no capture with that id';

/** Same cap as a typed credential; real keys are far shorter. */
const MAX_KEY_LENGTH = 16 * 1024;

const NEVER_FOUND = 'Hermes no longer has the key, so nothing was saved. Ask the agent to create a new key.';
const METHOD_MISSING =
  `This version of the agent stack can't hand keys to ${APP_NAME}. Update it, then ask the agent to create a new key.`;
const SOMETHING_ELSE = 'Hermes handed back something other than the key, so nothing was saved.';
const SAVE_FAILED = 'Unable to save the key.';

function isNotStoredYet(err: unknown): boolean {
  return err instanceof JsonRpcGatewayError && err.code === CAPTURE_ERROR && err.message.startsWith(NOT_STORED_YET);
}

/** The key from a take result, or null when it isn't the key the entry expects. */
function keyFrom(result: unknown, entry: CatalogEntry): string | null {
  if (!result || typeof result !== 'object') return null;
  const { name, value } = result as { name?: unknown; value?: unknown };
  if (name !== entry.apiKey.envName || typeof value !== 'string') return null;
  // Trimmed as the save trims it, so the form that is saved is the form that is redacted.
  const key = value.trim();
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) return null;
  return key;
}

type Taken = { ok: true; key: string } | { ok: false; error: string };

async function takeKey(
  args: { entry: CatalogEntry; captureId: string; onTakeSent?: () => Promise<void> },
  deps: Pick<ConnectCaptureDeps, 'take' | 'delay'>
): Promise<Taken> {
  await args.onTakeSent?.();
  for (let attempt = 0; ; attempt++) {
    let result: unknown;
    try {
      result = await deps.take({ id: args.captureId });
    } catch (err) {
      if (isNotStoredYet(err)) {
        const wait = RETRY_DELAYS_MS[attempt];
        if (wait === undefined) return { ok: false, error: NEVER_FOUND };
        await deps.delay(wait);
        continue;
      }
      if (err instanceof JsonRpcGatewayError && err.code === JSON_RPC_METHOD_NOT_FOUND) {
        return { ok: false, error: METHOD_MISSING };
      }
      // No key is in scope yet; Hermes's take messages never carry one (stack v0.3.18). Method
      // missing is handled above, so gatewayErrorText's own copy for it is never used here.
      const text = gatewayErrorText(err, [], { methodMissing: '', fallback: 'unknown error' });
      return { ok: false, error: `${APP_NAME} couldn't take the key from Hermes, so nothing was saved: ${text}` };
    }
    const key = keyFrom(result, args.entry);
    return key === null ? { ok: false, error: SOMETHING_ELSE } : { ok: true, key };
  }
}

/**
 * What a take and save left: whether the slot is now the default, or why nothing was saved.
 * It carries no key and no inference status, so a durable run can journal it.
 */
export type TakeAndSaveResult = { ok: true; isDefault: boolean } | { ok: false; error: string };

/**
 * Take the key with `vault.take` (one-shot) and save it into the entry's catalog slot, as the
 * Paste a key card does. `onTakeSent` runs once, before the first take, so a caller can record
 * that Hermes may have handed the key over. The key lives only inside this call; a failure's
 * text has it redacted.
 */
export async function takeAndSaveCapture(
  args: { entry: CatalogEntry; captureId: string; onTakeSent?: () => Promise<void> },
  deps: Pick<ConnectCaptureDeps, 'take' | 'save' | 'delay'>
): Promise<TakeAndSaveResult> {
  const taken = await takeKey(args, deps);
  if ('error' in taken) return { ok: false, error: taken.error };
  const { entry } = args;
  const slot = catalogSlotId(entry.id);
  let saved: SaveLlmConnectionResult;
  try {
    saved = await deps.save({
      endpointUrl: entry.connection.baseUrl,
      apiKey: taken.key,
      modelId: entry.connection.defaultModel,
      provider: entry.id,
      providerDisplayName: entry.displayName,
      authScheme: 'bearer',
      capabilities: MANUAL_LLM_CAPABILITIES,
      slot,
      makeDefault: false,
    });
  } catch (err) {
    saved = { success: false, error: errorText(err) };
  }
  if (saved.success) return { ok: true, isDefault: saved.status?.appDefault === slot };
  return { ok: false, error: redactSecrets(saved.error ?? '', [taken.key]) || SAVE_FAILED };
}

/** Probe the entry's catalog slot after a save. A probe that throws leaves health unknown; the card probes later. */
export async function probeCapturedSlot(
  args: { entry: CatalogEntry; isDefault: boolean },
  deps: Pick<ConnectCaptureDeps, 'probe'>
): Promise<{ health: LlmSlotHealth; isDefault: boolean }> {
  const slot = catalogSlotId(args.entry.id);
  try {
    const probed = await deps.probe(slot);
    return { health: probed.health, isDefault: probed.status ? probed.status.appDefault === slot : args.isDefault };
  } catch {
    return { health: 'unknown', isDefault: args.isDefault };
  }
}
