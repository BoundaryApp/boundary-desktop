import { APP_NAME } from '../../../../shared/buildIdentity';
import type { HermesAgentDeletePayload, HermesAgentDeleteResult } from '../../../../shared/types/hermesAgentTypes';
import { errorIdentity } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import { getStackFiles } from '../../stackHost/activeStack';
import { removeAgentFromCalendars } from '../calendar/calendarStore';
import { syncMacCalendarTokens } from '../calendar/macCalendarTokens';
import { notifyAgentsChanged } from './agentsChanged';
import { removeFromRegistry, RESERVED_SLUGS, runInAgentQueue } from './hermesAgents';
import { forgetAgentChats } from './hermesAgentSessions';
import {
  getOrchestratorRecord,
  getStoredAgent,
  listAgentSessionIds,
  listStoredChannels,
  removeStoredAgent,
} from './hermesAgentStore';
import { dropUnlistedChat } from './hermesChatSessions';
import { keepHeldSendsOfAgent } from './heldSends';
import { getHermesGatewaySession } from './hermesGatewaySession';
import { ORCHESTRATOR_SLUG } from './hermesOrchestrator';
import { readHermesProfileFolder } from './hermesProfilePaths';
import { holdAgent, stopTurnsOf } from './hermesRunningTurns';
import { broadcastSessionsChanged } from './hermesSessionsChanged';
import { deleteStepPlans } from './stepPlanStore';
import { JsonRpcGatewayError } from './vendor/json-rpc-channel';

/** How long a delete waits for the replies it stopped to end. */
const STOPPED_TURNS_WAIT_MS = 5_000;

/** How long a delete whose answer was lost is given to finish, and how often its folder is read. */
const LOST_ANSWER_WAIT_MS = 30_000;
const LOST_ANSWER_POLL_MS = 2_000;

/**
 * What is left of the profile. The folder decides, not Hermes's answer: the command also fails when
 * the folder is gone and only routing cleanup is left, and a reply can be lost. `files` is a
 * profile Hermes marked deleted whose folder is still there, as when the command was stopped part
 * way. A folder that can't be read counts as a profile still there.
 */
async function profileLeft(slug: string): Promise<'nothing' | 'files' | 'profile'> {
  try {
    const folder = await readHermesProfileFolder(getStackFiles(), slug);
    if (folder === 'profile') return 'profile';
    return folder === 'deleted' ? 'files' : 'nothing';
  } catch (err) {
    persistDebugLog('agents', 'profile folder unreadable', { slug, ...errorIdentity(err) });
    return 'profile';
  }
}

/** Runs Hermes's delete once, and says what it left. */
async function runProfileDelete(slug: string): Promise<'nothing' | 'files' | 'profile'> {
  let code: number | null = null;
  let answerLost = false;
  try {
    ({ code } = await getHermesGatewaySession().deleteProfile(slug));
  } catch (err) {
    // An error Hermes sent is an answer. A dropped connection or a timeout here isn't.
    answerLost = !(err instanceof JsonRpcGatewayError);
    persistDebugLog('agents', 'profile delete got no answer', { slug, ...errorIdentity(err) });
  }
  if (code) persistDebugLog('agents', 'profile delete reported a problem', { slug, code });
  let left = await profileLeft(slug);
  // Hermes may still be stopping the agent's gateway, which comes before the folder goes.
  for (let waited = 0; answerLost && left !== 'nothing' && waited < LOST_ANSWER_WAIT_MS; waited += LOST_ANSWER_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, LOST_ANSWER_POLL_MS));
    left = await profileLeft(slug);
  }
  return left;
}

/** Has Hermes delete the profile, once the agent's replies are stopped. Null, or why it failed. */
async function deleteProfile(slug: string): Promise<string | null> {
  const gateway = getHermesGatewaySession();
  try {
    await gateway.ensureConnected();
  } catch {
    // An earlier delete may have got this far and then failed on the registry.
    if ((await profileLeft(slug)) === 'nothing') return null;
    return `${APP_NAME} can’t reach the agent stack. Start it, then try again.`;
  }
  const own = listAgentSessionIds(slug);
  // A channel's turn doesn't say which member is speaking, so each of the agent's channels stops.
  const rooms = listStoredChannels().filter((c) => c.memberSlugs.includes(slug)).map((c) => c.sessionId);
  const roomIds = rooms.flatMap((id) => [id, gateway.runtimeSessionId(id) ?? id]);
  await stopTurnsOf(slug, [...own.all, ...roomIds], STOPPED_TURNS_WAIT_MS);
  // Closed, not deleted: Hermes may still refuse to delete the profile.
  for (const id of own.stored) await gateway.closeLiveSession(id);

  let left = await runProfileDelete(slug);
  // Hermes stopped part way. The same command removes the rest.
  if (left === 'files') left = await runProfileDelete(slug);
  if (left === 'files') return 'Hermes couldn’t remove all of this agent’s files. Try again.';
  return left === 'nothing' ? null : 'Hermes couldn’t delete this agent. Try again.';
}

/**
 * Deletes an agent the owner made: its Hermes profile, with its conversations, then its registry
 * row, then Boundary's records (ADR 0088). A failure at any step leaves the agent listed, and
 * deleting it again finishes the job.
 */
export function deleteHermesAgent(payload: HermesAgentDeletePayload): Promise<HermesAgentDeleteResult> {
  return runInAgentQueue(async () => {
    const agent = getStoredAgent(payload.slug?.trim() ?? '');
    if (!agent) return { success: false, error: 'Unknown agent.' };
    const { slug } = agent;
    if (agent.builtIn || RESERVED_SLUGS.has(slug) || slug === (getOrchestratorRecord()?.slug ?? ORCHESTRATOR_SLUG)) {
      return { success: false, error: `${APP_NAME} needs this agent, so it can’t be deleted.` };
    }
    const release = holdAgent(slug);
    try {
      const error = await deleteProfile(slug);
      if (error) return { success: false, error };
      // First: an agent list adds back any agent the registry still names.
      try {
        await removeFromRegistry(slug);
      } catch (err) {
        persistDebugLog('agents', 'registry row not removed', { slug, ...errorIdentity(err) });
        return {
          success: false,
          error: `Hermes deleted the agent, but ${APP_NAME} couldn’t update its agent list. Try again.`,
        };
      }
      // Before the agent's own record, which is what lets a delete that stopped be run again.
      const calendarsChanged = removeAgentFromCalendars(slug);
      // While the table that ties runtime ids to stored ones still has the agent's chats.
      deleteStepPlans(listAgentSessionIds(slug).stored);
      const { sessionIds } = removeStoredAgent(slug, new Date());
      forgetAgentChats(slug);
      for (const id of sessionIds) dropUnlistedChat(id);
      if (calendarsChanged) {
        await syncMacCalendarTokens().catch((err) =>
          persistDebugLog('calendars', 'mac calendar tokens not synced after an agent delete', errorIdentity(err))
        );
      }
      notifyAgentsChanged();
      broadcastSessionsChanged();
      return { success: true };
    } finally {
      release();
      // Its stopped turns left their held messages stored; a deleted agent's go to a new chat.
      await keepHeldSendsOfAgent(slug);
    }
  });
}
