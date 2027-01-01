import type * as SessionInference from '../sessionInference';
import { joinTurnLine, type TurnPlace } from '../workloadScheduler';

type Check = typeof SessionInference.ensureResolvedInferenceReady;

let sent = 0;

/** A send's place in line, taken now. */
export function takePlace(sessionId?: string, signal = new AbortController().signal): TurnPlace {
  sent += 1;
  return joinTurnLine({ requestId: `req-${sent}`, sessionIds: sessionId ? [sessionId] : [], sentAt: Date.now(), signal });
}

/**
 * What a send learns about its model, as a turn of its own that ends right after the check. The
 * module is imported on each call, so a test file's mocks are in place first.
 */
export async function checkInference(sessionId?: string, onApply?: Parameters<Check>[1]): ReturnType<Check> {
  const { ensureResolvedInferenceReady } = await import('../sessionInference');
  const place = takePlace(sessionId);
  try {
    return await ensureResolvedInferenceReady(sessionId, onApply, place);
  } finally {
    place.leave();
  }
}
