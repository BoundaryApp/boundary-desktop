import { getHermesGatewaySession } from './hermesGatewaySession';
import { chatProfile, dropUnlistedChat } from './hermesChatSessions';
import { discardHeldSendsOfChat } from './heldSends';
import { broadcastSessionsChanged } from './hermesSessionsChanged';
import { deleteSessionCrossings } from './hermesAgentStore';
import { deleteStepPlans } from './stepPlanStore';
import { JsonRpcGatewayError } from './vendor/json-rpc-channel';
import { errorText } from '../../../../shared/utils/errorText';

/** Hermes's `session.delete` code for a session it has no record of. */
const SESSION_NOT_FOUND = 4007;

/**
 * Deletes a chat's stored session and transcript in Hermes, closing its live session first, and
 * tells every window to list chats again. A chat Hermes no longer has counts as deleted. What
 * left the chat (boundary zones decision 10) goes with it, and so do its step plans.
 */
export async function deleteHermesSession(sessionId: string): Promise<{ deleted: boolean; error?: string }> {
  let storedId = sessionId;
  try {
    const gateway = getHermesGatewaySession();
    // Read first: the gateway forgets the runtime id's stored id once the session is deleted.
    storedId = gateway.storedSessionId(sessionId);
    await gateway.deleteSession(sessionId, { profile: chatProfile(sessionId) });
  } catch (error) {
    if (!(error instanceof JsonRpcGatewayError && error.code === SESSION_NOT_FOUND)) {
      return { deleted: false, error: errorText(error) };
    }
  }
  discardHeldSendsOfChat(storedId);
  deleteSessionCrossings(sessionId);
  deleteStepPlans([sessionId, storedId]);
  dropUnlistedChat(storedId);
  broadcastSessionsChanged();
  return { deleted: true };
}
