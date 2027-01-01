import { readProposal } from '../../../../shared/stepPlans';
import { errorIdentity } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import { pinStepPlanTools } from '../hermesSettingsApply';
import { appFeatureFlags, isFeatureFlagOn } from '../../../featureFlags';
import { handle, handleResult } from '../../../ipc';
import { broadcast } from '../../windows';
import { getPlanRuns, STEP_PLANS_FLAG } from './planRunsApp';
import { changeStepPlan, openStepPlan } from './stepPlanStore';


/** The chat's plan cards (ADR 0086): whether they show, the stored plan behind each, and its run. */
export function registerStepPlanHandlers(): void {
  handle('step-plans:is-on', () => isFeatureFlagOn(STEP_PLANS_FLAG));
  let was = isFeatureFlagOn(STEP_PLANS_FLAG);
  appFeatureFlags().onChange(() => {
    const now = isFeatureFlagOn(STEP_PLANS_FLAG);
    if (now === was) return;
    was = now;
    broadcast('step-plans:on-changed', now);
    if (now) {
      void pinStepPlanTools().catch((err: unknown) =>
        persistDebugLog('step-plans', 'step plan tools not pinned', errorIdentity(err))
      );
    }
  });

  handleResult('step-plans:open', async (_event, payload) => {
    const { sessionId, callId, proposal } = payload;
    if (!sessionId || !callId) return { success: false, error: 'Missing chat or plan.' };
    const read = readProposal(proposal);
    if ('error' in read) return { success: false, error: read.error };
    return { success: true, view: openStepPlan(sessionId, callId, read.value) };
  });

  handleResult('step-plans:change-step', async (_event, payload) => {
    const view = changeStepPlan(payload.sessionId, payload.callId, payload.stepId, payload.change);
    return view ? { success: true, view } : { success: false, error: 'That change couldn’t be saved.' };
  });

  handleResult('step-plans:summarise', (_event, payload) => getPlanRuns().summarise(payload));
  handle('step-plans:cancel-summary', (_event, payload) => getPlanRuns().cancelSummary(payload));
  handleResult('step-plans:run', (_event, payload) => getPlanRuns().run(payload));
  handleResult('step-plans:answer', async (_event, payload) => getPlanRuns().answer(payload));
  handleResult('step-plans:stop', async (_event, payload) => getPlanRuns().stop(payload.runId));
}
