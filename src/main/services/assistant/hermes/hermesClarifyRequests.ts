import type {
  HermesChatClarifyQuestion,
  HermesChatClarifyRequestEvent,
  HermesChatClarifyRespondPayload,
  HermesChatRespondResult,
} from '../../../../shared/types/hermesChat';
import type { ServerRequest } from './vendor/json-rpc-channel';
import { ParkedRequests, type ParkedResponder } from './parkedRequests';
import { persistDebugLog } from '../../../persistDebugLog';

/**
 * Hermes's `clarify` tool asks the person one to five questions through one `clarify` server
 * request and blocks the turn until it is answered, withdrawn (`request.cancel` after
 * `agent.clarify_timeout`, 90 s by default) or the socket drops.
 *
 * Hermes v0.23.2 always sends `{questions: [{qid, question, choices?, multi_select}]}`, a single
 * question as a one-entry list, and settles it from a response `{answers: {qid: string | null}}`:
 * `null` skips that question and a response without `answers` cancels the whole set. A
 * multi-select answer is a JSON array string. The first of two or more choices arrives with
 * " (Recommended)" appended; the tool strips it from answers, and so does Boundary.
 *
 * The vendored contract still describes an older single form (`question` / `choices`, answered
 * `{answer}`); the v0.23.2 registry has neither, so a request without `questions` is refused.
 */
export const CLARIFY_METHOD = 'clarify';

/** Debug-log area. Lines carry ids and counts only, never a question, choice or answer. */
const LOG_AREA = 'clarify';

/** Hermes's own limits (`tools/clarify_tool.py`). */
const MAX_QUESTIONS = 5;
const MAX_CHOICES = 4;
/** Generous cap on one typed answer. */
const MAX_ANSWER_LENGTH = 16 * 1024;
const RECOMMENDED_SUFFIX = '(Recommended)';

const parked = new ParkedRequests<HermesChatClarifyRequestEvent>();

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function stripRecommended(choice: string): { label: string; recommended: boolean } {
  const trimmed = choice.trim();
  if (trimmed.toLowerCase().endsWith(RECOMMENDED_SUFFIX.toLowerCase())) {
    return { label: trimmed.slice(0, -RECOMMENDED_SUFFIX.length).trim(), recommended: true };
  }
  return { label: trimmed, recommended: false };
}

function parseQuestion(raw: unknown, fallbackQid: string): HermesChatClarifyQuestion | null {
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as Record<string, unknown>;
  const question = text(entry.question);
  if (!question) return null;
  const qid = text(entry.qid) ?? fallbackQid;
  const choices: string[] = [];
  let recommended: string | undefined;
  if (Array.isArray(entry.choices)) {
    for (const choice of entry.choices) {
      if (typeof choice !== 'string' || !choice.trim()) continue;
      const parsed = stripRecommended(choice);
      if (!parsed.label) continue;
      // Only the first choice can carry the label (`mark_recommended`).
      if (parsed.recommended && choices.length === 0) recommended = parsed.label;
      choices.push(parsed.label);
      if (choices.length === MAX_CHOICES) break;
    }
  }
  return {
    qid,
    question,
    choices,
    ...(recommended ? { recommended } : {}),
    multiSelect: entry.multi_select === true && choices.length > 0,
  };
}

/** Answers Hermes already locked for this request (sent only on a reconnect replay). */
function lockedAnswers(raw: unknown, qids: Set<string>): Record<string, string | null> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const locked: Record<string, string | null> = {};
  for (const [qid, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!qids.has(qid)) continue;
    locked[qid] = typeof value === 'string' ? value : null;
  }
  return Object.keys(locked).length ? locked : undefined;
}

/** Park a clarify request until the person answers; null when it can't be shown. */
export function parkClarifyRequest(
  request: ServerRequest,
  respond: ParkedResponder = request.respond
): HermesChatClarifyRequestEvent | null {
  if (request.method !== CLARIFY_METHOD) return null;
  const params = request.params ?? {};
  const sessionId = text(params.session_id);
  if (!sessionId) return null;

  if (!Array.isArray(params.questions)) return null;
  if (params.questions.length === 0 || params.questions.length > MAX_QUESTIONS) return null;
  const questions: HermesChatClarifyQuestion[] = [];
  for (const [index, raw] of params.questions.entries()) {
    const question = parseQuestion(raw, `q${index}`);
    if (!question) return null;
    questions.push(question);
  }
  if (new Set(questions.map((q) => q.qid)).size !== questions.length) return null;

  const answered = lockedAnswers(params.answers, new Set(questions.map((q) => q.qid)));
  const event: HermesChatClarifyRequestEvent = {
    rpcRequestId: request.id,
    sessionId,
    questions,
    ...(answered ? { answered } : {}),
    replayed: Boolean(request.replayed),
  };
  parked.park(event, respond);
  persistDebugLog(LOG_AREA, 'asked', {
    rpcRequestId: event.rpcRequestId,
    sessionId,
    questions: questions.length,
    multiSelect: questions.filter((q) => q.multiSelect).length,
    replayed: event.replayed,
  });
  return event;
}

type AnswerCheck = { ok: true; wire: string | null } | { ok: false; error: string };

function wireAnswer(question: HermesChatClarifyQuestion, raw: unknown): AnswerCheck {
  if (raw === null || raw === undefined) return { ok: true, wire: null };
  if (Array.isArray(raw)) {
    if (!question.multiSelect) return { ok: false, error: 'Pick one answer' };
    const picked = raw.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
    if (picked.length !== raw.length) return { ok: false, error: 'Invalid answer' };
    if (picked.some((item) => item.length > MAX_ANSWER_LENGTH)) return { ok: false, error: 'That answer is too long' };
    return { ok: true, wire: picked.length ? JSON.stringify(picked) : null };
  }
  if (typeof raw !== 'string') return { ok: false, error: 'Invalid answer' };
  const answer = raw.trim();
  if (answer.length > MAX_ANSWER_LENGTH) return { ok: false, error: 'That answer is too long' };
  return { ok: true, wire: answer || null };
}

/**
 * Answer a parked clarify request. Without `answers` every question is skipped (Hermes reports
 * the set cancelled). A question left out of `answers` is sent as skipped. The request stays
 * parked when the answer couldn't be sent.
 */
export async function respondToClarifyRequest(
  payload: HermesChatClarifyRespondPayload
): Promise<HermesChatRespondResult> {
  const pending = parked.get(payload.rpcRequestId);
  if (!pending) {
    return { success: false, error: 'No pending question for that id', errorCode: 'not-pending' };
  }
  let result: Record<string, unknown>;
  if (!payload.answers) {
    result = {};
  } else {
    const known = new Map(pending.questions.map((q) => [q.qid, q]));
    if (Object.keys(payload.answers).some((qid) => !known.has(qid))) {
      return { success: false, error: 'Invalid answer' };
    }
    const answers: Record<string, string | null> = {};
    for (const question of pending.questions) {
      const checked = wireAnswer(question, payload.answers[question.qid]);
      if ('error' in checked) return { success: false, error: checked.error };
      answers[question.qid] = checked.wire;
    }
    result = { answers };
  }

  const answered = await parked.answer(payload.rpcRequestId, result);
  const values = result.answers ? Object.values(result.answers as Record<string, string | null>) : [];
  persistDebugLog(LOG_AREA, answered.success ? 'answered' : 'answer-failed', {
    rpcRequestId: payload.rpcRequestId,
    sessionId: pending.sessionId,
    cancelledAll: !result.answers,
    answered: values.filter((value) => value !== null).length,
    skipped: values.filter((value) => value === null).length,
  });
  return answered;
}

/** Forget a parked clarify request Hermes withdrew; true when one was parked. */
export function dropParkedClarifyRequest(rpcRequestId: string): boolean {
  const dropped = parked.drop(rpcRequestId);
  if (dropped) persistDebugLog(LOG_AREA, 'withdrawn', { rpcRequestId });
  return dropped;
}

/** Forget every parked clarify request and return them. */
export function clearParkedClarifyRequests(): HermesChatClarifyRequestEvent[] {
  const cleared = parked.clear();
  if (cleared.length) persistDebugLog(LOG_AREA, 'cleared', { count: cleared.length });
  return cleared;
}

export function listParkedClarifyRequests(): HermesChatClarifyRequestEvent[] {
  return parked.list();
}
