import type {
  HermesChatCredentialRequestEvent,
  HermesChatCredentialRespondPayload,
  HermesChatRespondResult,
  HermesCredentialRequestKind,
  SignupConnectOutcome,
} from '../../../../shared/types/hermesChat';
import type { ServerRequest } from './vendor/json-rpc-channel';
import { ParkedRequests, type ParkedResponder } from './parkedRequests';
import { catalogSlotId } from '../../../../shared/providerCatalog';
import { bindCapture, NO_RUN, type CaptureBinding } from '../../providerSignup/captureBinding';
import { getSignupRunHost } from '../../providerSignup/signupRunHost';
import { slotHasStoredKey } from '../../onboarding/OpenAiOnboardingStore';
import { storedIdFor } from './hermesSessionIds';
import { hostFromHelp } from '../../../../shared/integrationKeyHost';
import { errorName, errorText } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import { getSessionAgentSlug } from './hermesAgentStore';
import {
  integrationKeysHere,
  saveKeyFromCard,
  savedKeyFor,
  savedKeySummary,
} from '../../integrationKeys/integrationKeysService';
import { isOneOf } from '../../../../shared/utils/isOneOf';
import { filledText } from '../../../../shared/utils/coerce';
import type { LoginSaveOptions } from '../../../../shared/types/loginSaves';
import { getLoginSaves } from '../loginSaves/loginSavesRuntime';
import { APP_NAME } from '../../../../shared/buildIdentity';
import { THIS_HOST } from '../../../thisHost';

/**
 * Hermes asks the client for a credential through these server requests and
 * waits for `{ value }`; an empty value means skipped. Hermes saves the answer
 * itself and the model only learns whether it was stored.
 *
 * The value passes renderer → main → WebSocket once. Never log it, never keep it.
 */
export const CREDENTIAL_REQUEST_KINDS: readonly HermesCredentialRequestKind[] = [
  'secret',
  'vault.unlock_prompt',
  'vault.save_login',
  'vault.code',
  'vault.create_login',
  'vault.capture_secret',
];

/** Generous cap; real keys and passwords are far shorter. */
const MAX_VALUE_LENGTH = 16 * 1024;

const parked = new ParkedRequests<HermesChatCredentialRequestEvent>();

/**
 * `capture_id` of each parked viewer capture, by rpc id. It stays in main: the renderer's event
 * says only whether the capture can be connected.
 */
const captureIds = new Map<string, string>();

const NOT_CONNECTABLE = "This key can't be connected here.";

/** Viewer captures whose approve answer is being sent, so a second Connect can't send another. */
const answering = new Set<string>();

function isViewerCapture(event: HermesChatCredentialRequestEvent): boolean {
  return event.kind === 'vault.capture_secret' && event.destination === 'viewer';
}

/** The binding for `event` now. A run store that can't be read binds nothing. */
function bindingNow(event: HermesChatCredentialRequestEvent): CaptureBinding {
  try {
    return bindCapture(
      {
        sessionId: event.sessionId,
        name: event.name,
        origin: event.origin,
        destination: event.destination,
        captureId: captureIds.get(event.rpcRequestId),
      },
      { runFor: (ids) => getSignupRunHost().runForSession(ids), durableId: storedIdFor }
    );
  } catch {
    return { ok: false, reason: NO_RUN };
  }
}

/** Whether connecting would replace a key the slot holds; read without blocking the park. */
function slotHoldsKey(binding: Extract<CaptureBinding, { ok: true }>): boolean {
  try {
    return slotHasStoredKey(catalogSlotId(binding.entry.id));
  } catch {
    return false;
  }
}

export function isCredentialRequestKind(method: string): method is HermesCredentialRequestKind {
  return isOneOf(CREDENTIAL_REQUEST_KINDS, method);
}

/** Park a credential request until the user answers it; `respond` sends the answer. */
export function parkCredentialRequest(
  request: ServerRequest,
  respond: ParkedResponder = request.respond
): HermesChatCredentialRequestEvent | null {
  if (!isCredentialRequestKind(request.method)) return null;
  const params = request.params ?? {};
  const sessionId = filledText(params.session_id);
  if (!sessionId) return null;
  const field = (name: string): string | undefined => filledText(params[name]) ?? undefined;

  const event: HermesChatCredentialRequestEvent = {
    rpcRequestId: request.id,
    sessionId,
    kind: request.method,
    replayed: Boolean(request.replayed),
  };
  switch (request.method) {
    case 'secret': {
      event.envVar = field('env_var');
      event.prompt = field('prompt');
      if (!event.envVar) return null;
      const metadata = params.metadata && typeof params.metadata === 'object' ? (params.metadata as Record<string, unknown>) : {};
      const helpHost = hostFromHelp(filledText(metadata.help) ?? undefined);
      if (helpHost) event.helpHost = helpHost;
      event.keysHere = integrationKeysHere();
      const saved = event.keysHere ? savedKeySummary(event.envVar) : null;
      if (saved) event.savedKey = { host: saved.host };
      break;
    }
    case 'vault.unlock_prompt':
      event.backend = field('backend');
      event.displayName = field('display_name') ?? event.backend;
      break;
    case 'vault.save_login':
      event.origin = field('origin');
      event.site = field('site') ?? event.origin;
      if (!event.origin) return null;
      break;
    case 'vault.code':
      event.site = field('site');
      event.hint = field('hint');
      break;
    case 'vault.create_login':
      event.origin = field('origin');
      event.site = field('site') ?? event.origin;
      event.identifier = field('identifier');
      event.regenerate = params.regenerate === true;
      if (!event.origin) return null;
      break;
    case 'vault.capture_secret':
      event.origin = field('origin');
      event.site = field('site') ?? event.origin;
      event.name = field('name');
      event.destination =
        params.destination === 'env' || params.destination === 'viewer' ? params.destination : undefined;
      event.last4 = field('last4');
      event.replaces = params.replaces === true;
      if (!event.origin || !event.name || !event.destination) return null;
      break;
  }

  captureIds.delete(event.rpcRequestId);
  if (isViewerCapture(event)) {
    if (typeof params.capture_id === 'string') captureIds.set(event.rpcRequestId, params.capture_id);
    const binding = bindingNow(event);
    if ('reason' in binding) {
      event.signupRefusal = binding.reason;
    } else {
      event.signup = {
        catalogId: binding.entry.id,
        displayName: binding.entry.displayName,
        replaces: slotHoldsKey(binding),
      };
    }
  }

  parked.park(event, respond);
  return event;
}

/** The binding for a parked viewer capture when it can be connected now; null otherwise. */
function connectable(rpcRequestId: string): Extract<CaptureBinding, { ok: true }> | null {
  const binding = captureBindingFor(rpcRequestId);
  return binding && !('reason' in binding) ? binding : null;
}

function validValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_VALUE_LENGTH;
}

/** Answer a parked credential request. It stays parked when the answer couldn't be sent. */
export async function respondToCredentialRequest(
  payload: HermesChatCredentialRespondPayload
): Promise<HermesChatRespondResult> {
  const pending = parked.get(payload.rpcRequestId);
  if (!pending) {
    return { success: false, error: 'No pending credential request for that id', errorCode: 'not-pending' };
  }
  const { kind } = pending;

  let value = '';
  let loginSave: { sent(): void; undo(): void } | null = null;
  if (kind === 'vault.save_login') {
    const login = payload.login;
    if (login) {
      if (typeof login.identifier !== 'string' || login.identifier.length > MAX_VALUE_LENGTH) {
        return { success: false, error: 'Invalid username' };
      }
      if (!validValue(login.password)) {
        return { success: false, error: 'Enter a password' };
      }
      value = JSON.stringify({ identifier: login.identifier, password: login.password });
    }
  } else if (kind === 'vault.create_login') {
    // Hermes reads `{"generate": true}` or `{"password": "..."}`; "" declines.
    const answer = payload.createLogin;
    if (answer) {
      if ('password' in answer) {
        if (!validValue(answer.password)) {
          return { success: false, error: 'Enter a password' };
        }
        value = JSON.stringify({ password: answer.password });
      } else if (answer.generate === true) {
        value = JSON.stringify({ generate: true });
      } else {
        return { success: false, error: 'Invalid answer' };
      }
      // Recorded before the answer goes, so the event for the stored login can't arrive first.
      if (payload.bitwarden) {
        try {
          loginSave = getLoginSaves().choose({ ...pending, storedId: storedIdFor(pending.sessionId) }, payload.bitwarden);
        } catch (error) {
          // The store couldn't be opened. Hermes still gets its answer.
          persistDebugLog('login-saves', 'choice not recorded', { error: errorName(error) });
        }
      }
    }
  } else if (kind === 'vault.capture_secret') {
    // Hermes reads "approve"; anything else declines. A viewer capture is approved only when main
    // binds it to a sign-up run now; the renderer's view of the card is not trusted.
    if (payload.approve === true) {
      if (pending.destination !== 'env') {
        const binding = connectable(payload.rpcRequestId);
        if (!binding) return { success: false, error: NOT_CONNECTABLE };
        // No await since the checks above, so a second Connect can't send "approve" twice.
        if (answering.has(payload.rpcRequestId)) {
          return { success: false, error: 'No pending credential request for that id', errorCode: 'not-pending' };
        }
        answering.add(payload.rpcRequestId);
        let answered: HermesChatRespondResult;
        try {
          answered = await parked.answer(payload.rpcRequestId, { value: 'approve' });
        } finally {
          answering.delete(payload.rpcRequestId);
        }
        if (!answered.success) return answered;
        captureIds.delete(payload.rpcRequestId);
        // The run takes the key, saves it and probes the slot; it finishes a cut-off take on the next launch.
        const outcome = await getSignupRunHost().connect([pending.sessionId, storedIdFor(pending.sessionId)], {
          captureId: binding.captureId,
          slotHadKey: pending.signup?.replaces === true,
        });
        const signupConnect: SignupConnectOutcome =
          'catalogId' in outcome
            ? outcome
            : { ok: false, catalogId: binding.entry.id, displayName: binding.entry.displayName, error: outcome.error };
        return { ...answered, signupConnect };
      }
      value = 'approve';
    }
  } else if (kind === 'secret' && (pending.keysHere || payload.integrationKey)) {
    const placeholder = await integrationKeyAnswer(pending, payload);
    if (typeof placeholder !== 'string') return placeholder;
    value = placeholder;
  } else if (payload.value !== undefined) {
    if (!validValue(payload.value)) {
      return { success: false, error: 'Enter a value' };
    }
    value = payload.value;
  }

  const answered = await parked.answer(payload.rpcRequestId, { value });
  if (answered.success) loginSave?.sent();
  else loginSave?.undo();
  if (answered.success) captureIds.delete(payload.rpcRequestId);
  return answered;
}

/**
 * A `secret` answer when Boundary keeps the key (ADR 0082 §1): the placeholder to send Hermes,
 * '' to skip, or why it can't be answered. The key is saved and pushed to the bridge first, so
 * the placeholder works as soon as Hermes has it.
 */
async function integrationKeyAnswer(
  pending: HermesChatCredentialRequestEvent,
  payload: HermesChatCredentialRespondPayload
): Promise<string | HermesChatRespondResult> {
  const answer = payload.integrationKey;
  if (!pending.keysHere) {
    return { success: false, error: `This stack doesn't run on ${THIS_HOST}, so ${APP_NAME} can't keep the key.` };
  }
  const name = pending.envVar ?? '';
  if (answer && 'useSaved' in answer) {
    const saved = await savedKeyFor(name);
    return saved ? saved.placeholder : { success: false, error: 'There is no saved key for this. Enter the key.' };
  }
  if (payload.value === undefined && !answer) return '';
  if (!validValue(payload.value)) return { success: false, error: 'Enter a value' };
  const bind = answer && 'host' in answer ? answer : null;
  if (!bind) return { success: false, error: 'Enter the site the key is used for.' };
  const ids = [storedIdFor(pending.sessionId), pending.sessionId];
  let agent: string | null = null;
  try {
    agent = ids.map(getSessionAgentSlug).find(Boolean) ?? null;
  } catch {
    // The agent is only shown in Settings; a store that can't be read leaves it unknown.
  }
  try {
    const { placeholder } = await saveKeyFromCard({ name, host: bind.host, placement: bind.placement, key: payload.value, agent });
    return placeholder;
  } catch (error) {
    return { success: false, error: errorText(error, 'The key could not be saved.') };
  }
}

/** The binding for a parked viewer capture, recomputed now; null for anything else. */
export function captureBindingFor(rpcRequestId: string): CaptureBinding | null {
  const pending = parked.get(rpcRequestId);
  return pending && isViewerCapture(pending) ? bindingNow(pending) : null;
}

/** What a parked new-login card can offer to save to; null when it shows no choice. */
export async function loginSaveOptionsFor(rpcRequestId: string): Promise<LoginSaveOptions | null> {
  const pending = parked.get(rpcRequestId);
  if (pending?.kind !== 'vault.create_login') return null;
  return getLoginSaves().options({ ...pending, storedId: storedIdFor(pending.sessionId) });
}

/** Forget a parked credential request Hermes withdrew; true when one was parked. */
export function dropParkedCredentialRequest(rpcRequestId: string): boolean {
  captureIds.delete(rpcRequestId);
  return parked.drop(rpcRequestId);
}

/** Forget every parked credential request and return them. */
export function clearParkedCredentialRequests(): HermesChatCredentialRequestEvent[] {
  captureIds.clear();
  return parked.clear();
}

export function listParkedCredentialRequests(): HermesChatCredentialRequestEvent[] {
  return parked.list();
}
