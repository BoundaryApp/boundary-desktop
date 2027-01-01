import { randomBytes } from 'node:crypto';
import type { ResolvedSessionInference } from '../../../shared/types/inference';
import type { InferenceChainSlot } from '../../../shared/types/inferenceChain';
import type { InferenceSlotId } from '../../../shared/types/onboarding';
import { endpointPath } from '../../../shared/utils/endpointUrl';
import { resolveAppDefault } from '../assistant/hermes/resolveSessionInference';
import { llmRequestHeaders } from '../onboarding/llmEndpoint';
import { getSlotLlmConnection, type LlmConnection } from '../onboarding/OpenAiOnboardingStore';
import { planAppInferenceChain, type ChainPlan } from './inferenceChainService';
import {
  ensureInferenceRouter,
  latestInferenceRouterServed,
  routeOnce,
  type InferenceRouterEndpoint,
} from './inferenceRouterService';
import { isLoneLocal } from './localGate';
import { ROUTER_SERVED_HEADER, type RouterChain, type RouterServed } from './router/chainRouter';
import { ONCE_SESSION_PREFIX, ROUTER_ERROR_TYPE, ROUTER_SESSION_HEADER } from './router/routerWire';

/**
 * One streamed OpenAI-compatible chat request to the app's default chat model and its fallbacks,
 * for main-process features that aren't a chat. It ignores chat overrides and project pins, and
 * plans the way a chat with no privacy lock is planned: a lone cloud model is called directly; a
 * chain or a local model goes through the inference router under its own session key, so the
 * chain chats use is left alone. There a request to a local model waits at the model gate with
 * the chats' (ADR 0035), though it isn't a turn and takes no part in the turn hold. It doesn't
 * need the agent stack.
 *
 * Nothing here logs: callers log metadata (slot, milliseconds, tokens), never the text.
 */

export type OnceMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export interface OnceOptions {
  temperature: number;
  maxTokens: number;
  signal?: AbortSignal;
  /** How long the whole request may take, reply included. Defaults to 10 minutes. */
  capMs?: number;
  /** Called on each delta that carries text, reasoning included, to show the model is producing. */
  onProgress?: () => void;
}

export type OnceResult =
  | {
      ok: true;
      text: string;
      finish: 'stop' | 'length' | 'other';
      /** Tokens the model wrote, from the reply's usage chunk; null when it sent none. */
      tokens: number | null;
      ms: number;
      /** The slot that answered; for a routed request, the chain entry the router served from. */
      slot: InferenceChainSlot;
    }
  | {
      ok: false;
      reason: 'no-model' | 'refused' | 'unreachable' | 'status' | 'cancelled' | 'timeout';
      /** A sentence a person can read. */
      problem: string;
    };

export interface OnceDeps {
  resolve: () => Promise<ResolvedSessionInference | null>;
  plan: () => Promise<ChainPlan>;
  connection: (slot: InferenceSlotId) => Promise<LlmConnection | null>;
  router: {
    ensure: () => Promise<InferenceRouterEndpoint>;
    routeOnce: (sessionKey: string, chain: RouterChain) => () => void;
    /** Who answered the key's request, until it is released. */
    served: (sessionKey: string) => Pick<RouterServed, 'entryKey'> | null;
  };
  fetch: typeof fetch;
  now: () => number;
}

const DEFAULT_CAP_MS = 10 * 60_000;

type Failure = Extract<OnceResult, { ok: false }>;

function fail(reason: Failure['reason'], problem: string): Failure {
  return { ok: false, reason, problem };
}

const NO_MODEL = 'No chat model is set up. Pick one in Inference.';

const UNREACHABLE = 'The model couldn’t be reached.';

/** Where the request goes, or why it can't go anywhere. */
interface Target {
  url: string;
  headers: Record<string, string>;
  model: string;
  slot: InferenceChainSlot;
  chain?: RouterChain;
  /** The chain entry the router served from, read before `release`. */
  served?: () => string | undefined;
  release?: () => void;
}

async function planTarget(deps: OnceDeps, resolved: ResolvedSessionInference): Promise<Target | Failure> {
  const plan = await deps.plan();
  if (plan.kind === 'refused') return fail('refused', plan.error);
  if (plan.kind === 'routed') {
    if (plan.offline) return fail('refused', plan.offline);
    const endpoint = await deps.router.ensure();
    const sessionKey = `${ONCE_SESSION_PREFIX}${randomBytes(8).toString('hex')}`;
    return {
      url: `http://127.0.0.1:${endpoint.port}/v1/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${endpoint.token}`,
        [ROUTER_SESSION_HEADER]: sessionKey,
      },
      model: plan.chain.modelId,
      slot: resolved.slot,
      chain: plan.chain,
      served: () => deps.router.served(sessionKey)?.entryKey,
      release: deps.router.routeOnce(sessionKey, plan.chain),
    };
  }
  // A shared model or a pool always plans as routed or refused; direct is a slot's own connection.
  if (resolved.slot === 'peer' || resolved.slot === 'confidential') return fail('no-model', NO_MODEL);
  const connection = await deps.connection(resolved.slot);
  if (!connection) return fail('no-model', NO_MODEL);
  // The same headers the connection was verified with in Inference.
  const headers = llmRequestHeaders(connection);
  return {
    url: endpointPath(connection.endpointUrl, 'chat/completions'),
    headers,
    // The app's first entry can name another model of its account; the connection holds the account's own.
    model: resolved.modelId,
    slot: resolved.slot,
  };
}

interface ErrorBody {
  message?: unknown;
  type?: unknown;
  code?: unknown;
}

/** The router's own error sentence, which names no secret; any other text is the provider's. */
function errorSentence(error: ErrorBody | undefined, status: unknown): string {
  if (error?.type === ROUTER_ERROR_TYPE && typeof error.message === 'string') return error.message;
  const http = typeof status === 'number' ? ` (HTTP ${status})` : '';
  return `The model answered with an error${http}.`;
}

/**
 * The model's error, or the router's. The router answers 503 itself when no entry was reached; for
 * a lone local model that means its server is off, as a refused connection does without a router.
 */
function answeredWithError(target: Target, error: ErrorBody | undefined, status: unknown): Failure {
  const loneLocal = target.chain !== undefined && isLoneLocal(target.chain.entries);
  if (loneLocal && status === 503 && error?.type === ROUTER_ERROR_TYPE) return fail('unreachable', UNREACHABLE);
  return fail('status', errorSentence(error, status));
}

async function errorOf(response: Response): Promise<ErrorBody | undefined> {
  let error: ErrorBody | undefined;
  try {
    error = ((await response.json()) as { error?: ErrorBody }).error;
  } catch {
    // Not JSON: the status is all there is to say.
  }
  return error;
}

interface StreamChunk {
  choices?: Array<{
    delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
    finish_reason?: unknown;
  }>;
  usage?: { completion_tokens?: unknown } | null;
  /** How the router reports a failure once it has sent its 200, after a wait at the model gate. */
  error?: ErrorBody | null;
}

interface ReadReply {
  text: string;
  finishReason: string | null;
  tokens: number | null;
  error?: ErrorBody;
}

/** Reads an SSE chat completion to its end, or until the reader is cancelled. */
async function readStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onProgress: (() => void) | undefined
): Promise<ReadReply> {
  const decoder = new TextDecoder();
  const reply: ReadReply = { text: '', finishReason: null, tokens: null };
  let buffered = '';
  const line = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(data) as StreamChunk;
    } catch {
      return;
    }
    if (chunk.error) reply.error = chunk.error;
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    const content = typeof delta?.content === 'string' ? delta.content : '';
    const thinking =
      (typeof delta?.reasoning_content === 'string' && delta.reasoning_content) ||
      (typeof delta?.reasoning === 'string' && delta.reasoning);
    if (content) reply.text += content;
    if (content || thinking) onProgress?.();
    if (typeof choice?.finish_reason === 'string') reply.finishReason = choice.finish_reason;
    if (typeof chunk.usage?.completion_tokens === 'number') reply.tokens = chunk.usage.completion_tokens;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    lines.forEach(line);
  }
  buffered += decoder.decode();
  if (buffered) line(buffered);
  return reply;
}

function finishOf(reason: string | null): 'stop' | 'length' | 'other' {
  return reason === 'stop' || reason === 'length' ? reason : 'other';
}

export function createAskChatModelOnce(deps: OnceDeps) {
  return async function askChatModelOnce(messages: OnceMessage[], options: OnceOptions): Promise<OnceResult> {
    const startedAt = deps.now();
    if (options.signal?.aborted) return fail('cancelled', 'The request was cancelled.');
    let target: Target | Failure;
    try {
      const resolved = await deps.resolve();
      if (!resolved?.configured) return fail('no-model', NO_MODEL);
      target = await planTarget(deps, resolved);
    } catch {
      // Reading the settings or starting the router failed; nothing was sent.
      return fail('unreachable', UNREACHABLE);
    }
    if ('ok' in target) return target;

    const controller = new AbortController();
    let timedOut = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const stop = (): void => {
      controller.abort();
      // A body that ignores the signal still ends its pending read.
      void reader?.cancel().catch((): undefined => undefined);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.capMs ?? DEFAULT_CAP_MS);
    options.signal?.addEventListener('abort', stop, { once: true });
    // Aborted while resolving, planning or starting the router, before the listener was added:
    // the try below returns cancelled without sending, and its finally releases a once key.
    if (options.signal?.aborted) stop();
    const stopped = (): Failure | null => {
      if (timedOut) return fail('timeout', 'The model took longer than the time limit, so the request stopped.');
      if (controller.signal.aborted) return fail('cancelled', 'The request was cancelled.');
      return null;
    };

    try {
      const early = stopped();
      if (early) return early;
      let response: Response;
      try {
        response = await deps.fetch(target.url, {
          method: 'POST',
          headers: target.headers,
          body: JSON.stringify({
            model: target.model,
            messages,
            stream: true,
            stream_options: { include_usage: true },
            temperature: options.temperature,
            max_tokens: options.maxTokens,
          }),
          signal: controller.signal,
        });
      } catch {
        return stopped() ?? fail('unreachable', UNREACHABLE);
      }
      if (!response.ok) {
        const error = await errorOf(response);
        return stopped() ?? answeredWithError(target, error, response.status);
      }
      if (!response.body) return stopped() ?? fail('unreachable', 'The model sent no reply.');
      reader = response.body.getReader();
      // Aborted between the answer's head and here: nothing will cancel the read otherwise.
      if (controller.signal.aborted) void reader.cancel().catch((): undefined => undefined);
      let reply: ReadReply;
      try {
        reply = await readStream(reader, options.onProgress);
      } catch {
        return stopped() ?? fail('unreachable', 'The model’s reply broke off.');
      }
      const halted = stopped();
      if (halted) return halted;
      if (reply.error) return answeredWithError(target, reply.error, reply.error.code);
      // A reply the router held open at the gate has no served header.
      const servedKey = response.headers.get(ROUTER_SERVED_HEADER) ?? target.served?.();
      const servedSlot = target.chain?.entries.find((state) => state.key === servedKey)?.entry.slot;
      return {
        ok: true,
        text: reply.text,
        finish: finishOf(reply.finishReason),
        tokens: reply.tokens,
        ms: deps.now() - startedAt,
        slot: servedSlot ?? target.slot,
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', stop);
      target.release?.();
    }
  };
}

/** Whether the app has a default chat model set up; says nothing about whether it answers. */
export async function chatModelReady(): Promise<boolean> {
  return (await resolveAppDefault())?.configured === true;
}

/** The helper with the app's own settings, router and network. */
export const askChatModelOnce = createAskChatModelOnce({
  resolve: resolveAppDefault,
  // The request leaves from this computer, so no container has to reach the router.
  plan: () => planAppInferenceChain({ gateLocal: true }),
  connection: getSlotLlmConnection,
  router: { ensure: ensureInferenceRouter, routeOnce, served: latestInferenceRouterServed },
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
});
