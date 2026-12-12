import type {
  HermesChatCredentialRequestEvent,
  HermesChatCredentialRespondPayload,
  HermesChatRespondResult,
  HermesCredentialRequestKind,
} from '../../../../shared/types/hermesChat';
import type { ServerRequest } from './vendor/json-rpc-channel';
import { ParkedRequests, type ParkedResponder } from './parkedRequests';
import { catalogSlotId } from '../../../../shared/providerCatalog';
import { bindCapture, type CaptureBinding } from '../../providerSignup/captureBinding';
import { getSignupRuns } from '../../providerSignup/signupRuns';
import { slotHasStoredKey } from '../../onboarding/OpenAiOnboardingStore';
import { storedIdFor } from './hermesSessionIds';
import { connectCapture, type ConnectCaptureDeps } from '../../providerSignup/connectCapture';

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

const NO_RUN = "This chat isn't a sign-up Boundary started, so the key can't be connected from here.";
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
      { runFor: (ids) => getSignupRuns().forSession(ids), durableId: storedIdFor }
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
  return (CREDENTIAL_REQUEST_KINDS as readonly string[]).includes(method);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Park a credential request until the user answers it; `respond` sends the answer. */
export function parkCredentialRequest(
  request: ServerRequest,
  respond: ParkedResponder = request.respond
): HermesChatCredentialRequestEvent | null {
  if (!isCredentialRequestKind(request.method)) return null;
  const params = request.params ?? {};
  const sessionId = str(params.session_id);
  if (!sessionId) return null;

  const event: HermesChatCredentialRequestEvent = {
    rpcRequestId: request.id,
    sessionId,
    kind: request.method,
    replayed: Boolean(request.replayed),
  };
  switch (request.method) {
    case 'secret':
      event.envVar = str(params.env_var);
      event.prompt = str(params.prompt);
      if (!event.envVar) return null;
      break;
    case 'vault.unlock_prompt':
      event.backend = str(params.backend);
      event.displayName = str(params.display_name) ?? event.backend;
      break;
    case 'vault.save_login':
      event.origin = str(params.origin);
      event.site = str(params.site) ?? event.origin;
      if (!event.origin) return null;
      break;
    case 'vault.code':
      event.site = str(params.site);
      event.hint = str(params.hint);
      break;
    case 'vault.create_login':
      event.origin = str(params.origin);
      event.site = str(params.site) ?? event.origin;
      event.identifier = str(params.identifier);
      event.regenerate = params.regenerate === true;
      if (!event.origin) return null;
      break;
    case 'vault.capture_secret':
      event.origin = str(params.origin);
      event.site = str(params.site) ?? event.origin;
      event.name = str(params.name);
      event.destination =
        params.destination === 'env' || params.destination === 'viewer' ? params.destination : undefined;
      event.last4 = str(params.last4);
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

/**
 * The live take, save and probe. Imported when first used: the gateway session imports this
 * module, and the save path pulls in the onboarding handlers.
 */
async function connectDeps(): Promise<ConnectCaptureDeps> {
  const [{ getHermesGatewaySession }, { saveLlmConnectionChecked }, { probeSlotHealth }] = await Promise.all([
    import('./hermesGatewaySession'),
    import('../../onboarding/ipcHandlers'),
    import('../../onboarding/probeSlotHealth'),
  ]);
  return {
    take: (params) => getHermesGatewaySession().requestVault('vault.take', params),
    save: saveLlmConnectionChecked,
    probe: probeSlotHealth,
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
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
    }
  } else if (kind === 'vault.capture_secret') {
    // Hermes reads "approve"; anything else declines. A viewer capture is approved only when main
    // binds it to a sign-up run now; the renderer's view of the card is not trusted.
    if (payload.approve === true) {
      if (pending.destination !== 'env') {
        if (!connectable(payload.rpcRequestId)) return { success: false, error: NOT_CONNECTABLE };
        const deps = await connectDeps();
        // Checked again after the await, with none between this check and the answer, so a
        // second Connect or a withdrawn request can't send "approve" twice or take twice.
        if (!parked.get(payload.rpcRequestId) || answering.has(payload.rpcRequestId)) {
          return { success: false, error: 'No pending credential request for that id', errorCode: 'not-pending' };
        }
        const binding = connectable(payload.rpcRequestId);
        if (!binding) return { success: false, error: NOT_CONNECTABLE };
        answering.add(payload.rpcRequestId);
        let answered: HermesChatRespondResult;
        try {
          answered = await parked.answer(payload.rpcRequestId, { value: 'approve' });
        } finally {
          answering.delete(payload.rpcRequestId);
        }
        if (!answered.success) return answered;
        captureIds.delete(payload.rpcRequestId);
        const signupConnect = await connectCapture(
          { sessionId: pending.sessionId, entry: binding.entry, captureId: binding.captureId },
          deps
        );
        if (signupConnect.ok) {
          try {
            getSignupRuns().markConnected([pending.sessionId, storedIdFor(pending.sessionId)]);
          } catch {
            // The key is saved; a run record that can't be marked must not fail the answer.
          }
        }
        return { ...answered, signupConnect };
      }
      value = 'approve';
    }
  } else if (payload.value !== undefined) {
    if (!validValue(payload.value)) {
      return { success: false, error: 'Enter a value' };
    }
    value = payload.value;
  }

  const answered = await parked.answer(payload.rpcRequestId, { value });
  if (answered.success) captureIds.delete(payload.rpcRequestId);
  return answered;
}

/** The binding for a parked viewer capture, recomputed now; null for anything else. */
export function captureBindingFor(rpcRequestId: string): CaptureBinding | null {
  const pending = parked.get(rpcRequestId);
  return pending && isViewerCapture(pending) ? bindingNow(pending) : null;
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
