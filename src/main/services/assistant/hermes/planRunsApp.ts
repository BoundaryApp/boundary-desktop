import { randomInt } from 'node:crypto';
import { BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import { appFeatureFlags, isFeatureFlagOn } from '../../../featureFlags';
import { persistDebugLog } from '../../../persistDebugLog';
import { isTearingDown } from '../../../quitState';
import { showWindowNotification } from '../../notifications';
import { getRunJournal } from '../../runs/runJournal';
import { isRemoteStackLocation } from '../../stackHost/stackHostLocation';
import { broadcast } from '../../windows';
import { isLocalAssistantStackMode } from '../localStackMode';
import { getAssistantStackLifecycle, onAssistantStackLifecycle } from '../stackLifecycle';
import { stackLocationScope } from '../stackLocationScope';
import { getSessionAgentSlug, sessionIdsOf } from './hermesAgentStore';
import { listParkedApprovals, onParkedApprovalsChanged } from './hermesApprovals';
import { chatProfile, createPlanRunChat, runPlanStepTurn } from './hermesChatSessions';
import { getHermesGatewaySession } from './hermesGatewaySession';
import { agentHeld } from './hermesRunningTurns';
import { summariseChat } from './planChatSummary';
import { createPlanRuns, type PlanRuns } from './planRuns';

export const STEP_PLANS_FLAG = 'BOUNDARY_STEP_PLANS';

const RUN_ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

let shared: PlanRuns | null = null;

/** The app's plan run host: the shared journal, the active stack and its chats. */
export function getPlanRuns(): PlanRuns {
  shared ??= createPlanRuns({
    store: getRunJournal(),
    scope: () => `plans:${stackLocationScope()}`,
    onStackChange: onAssistantStackLifecycle,
    stackReady: () => getAssistantStackLifecycle().phase === 'ready',
    // `stopAssistantStack` leaves a stack folder the user named, and one on another computer, running.
    quitStopsStack: () => !isRemoteStackLocation() && !isLocalAssistantStackMode(),
    tearingDown: isTearingDown,
    flagOn: () => isFeatureFlagOn(STEP_PLANS_FLAG),
    onFlagChange: (listener) => appFeatureFlags().onChange(listener),
    chats: {
      agentOf: (sessionId) => sessionIdsOf(sessionId).map(getSessionAgentSlug).find(Boolean) ?? BUILTIN_ASSISTANT_SLUG,
      agentHeld,
      summarise: summariseChat,
      create: createPlanRunChat,
      runTurn: runPlanStepTurn,
      transcript: (sessionId) => getHermesGatewaySession().readTranscript(sessionId, { profile: chatProfile(sessionId) }),
      interrupt: (runtimeId) => getHermesGatewaySession().interruptTurn(runtimeId),
      replayApprovals: (runtimeId) => getHermesGatewaySession().replayPendingApprovals([runtimeId]),
      approvalWaiting: (sessionId) => listParkedApprovals(sessionIdsOf(sessionId)).length > 0,
      onApprovalsChanged: onParkedApprovalsChanged,
    },
    notify: (notice) => showWindowNotification(notice),
    onChanged: (event) => broadcast('step-plans:run-changed', event),
    newRunId: () => Array.from({ length: 8 }, () => RUN_ID_CHARS[randomInt(RUN_ID_CHARS.length)]).join(''),
    log: (message, data) => persistDebugLog('step-plans', message, data),
  });
  return shared;
}
