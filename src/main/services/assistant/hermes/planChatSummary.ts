import type { HermesChatMessage } from '../../../../shared/types/hermesChat';
import type { ResolvedSessionInference } from '../../../../shared/types/inference';
import { errorIdentity } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import { createAskChatModelOnce } from '../../inference/askChatModelOnce';
import { ensureInferenceRouter, latestInferenceRouterServed, routeOnce } from '../../inference/inferenceRouterService';
import { getSlotLlmConnection } from '../../onboarding/OpenAiOnboardingStore';
import { getSessionInference } from './hermesAgentStore';
import { getHermesChatHistory } from './hermesChatSessions';
import { resolveSessionInference } from './resolveSessionInference';
import { planSessionChain } from './sessionInference';

/**
 * The summary of a chat that a plan run starts from. The chat is sent only where it could send a
 * message itself: its own model and chain, with its project's privacy lock. A busy local model is
 * waited for at the router's gate, with the chats' requests.
 */

/** How much of the chat, newest first, goes to the model. */
export const CHAT_SUMMARY_INPUT_MAX = 24_000;
/** Room for a reasoning model's thinking as well as the summary. */
const SUMMARY_MAX_TOKENS = 2000;

const INSTRUCTION =
  'Summarise the chat below for an assistant that will carry out a plan agreed in it and cannot ' +
  'see the chat. Keep the goal, the facts, names, files and decisions it needs, and what the user ' +
  'asked to avoid. Write plain text, at most 300 words, with no preamble.';

const UNREADABLE = 'The chat couldn’t be read, so no summary was written.';

/** The newest messages that fit, oldest first. One message too long on its own keeps its end. */
function newestText(messages: HermesChatMessage[]): string {
  let text = '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const { role, content } = messages[i];
    if ((role !== 'user' && role !== 'assistant') || !content.trim()) continue;
    const line = `${role === 'user' ? 'User' : 'Assistant'}: ${content.trim()}`;
    const joined = text ? `${line}\n\n${text}` : line;
    if (joined.length > CHAT_SUMMARY_INPUT_MAX) return text || line.slice(-CHAT_SUMMARY_INPUT_MAX);
    text = joined;
  }
  return text;
}

type Model = ResolvedSessionInference | null;

/** The chat's model as it is now, or why nothing may be sent. */
async function chatModel(sessionId: string): Promise<{ resolved: Model } | { error: string }> {
  const resolved = await resolveSessionInference(sessionId);
  // The resolver moves past a chat's own model when its connection is gone; this must not.
  if (getSessionInference(sessionId) && resolved?.provenance !== 'chat-override') {
    return { error: 'This chat’s model isn’t connected, so no summary was written.' };
  }
  return { resolved };
}

function ask(sessionId: string, resolved: Model, transcript: string, signal: AbortSignal | undefined) {
  const once = createAskChatModelOnce({
    resolve: async () => resolved,
    // Only asked once `resolve` has answered with a configured model.
    plan: () => planSessionChain(sessionId, resolved!),
    connection: getSlotLlmConnection,
    router: { ensure: ensureInferenceRouter, routeOnce, served: latestInferenceRouterServed },
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
  });
  return once(
    [
      { role: 'system', content: INSTRUCTION },
      { role: 'user', content: transcript },
    ],
    { temperature: 0.2, maxTokens: SUMMARY_MAX_TOKENS, ...(signal ? { signal } : {}) }
  );
}

export async function summariseChat(
  sessionId: string,
  /** Aborting it ends the wait for a busy local model, or the request. */
  signal?: AbortSignal
): Promise<{ text: string } | { error: string }> {
  try {
    const history = await getHermesChatHistory(sessionId);
    if (!history.success) return { error: UNREADABLE };
    const transcript = newestText(history.messages);
    if (!transcript) return { error: 'This chat has nothing to summarise yet.' };
    const model = await chatModel(sessionId);
    if ('error' in model) return model;
    const answer = await ask(sessionId, model.resolved, transcript, signal);
    if (answer.ok === false) return { error: answer.problem };
    const text = answer.text.trim();
    return text ? { text } : { error: 'The model sent no summary.' };
  } catch (err) {
    // The error's name and code only: a message can quote the chat.
    persistDebugLog('step-plans', 'chat summary failed', errorIdentity(err));
    return { error: UNREADABLE };
  }
}
