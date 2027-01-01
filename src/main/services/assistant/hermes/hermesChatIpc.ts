import type { SkillWriteResolvePayload } from '../../../../shared/skillWrites';
import { listStagedSkillWrites, resolveStagedSkillWrite } from './hermesSkillWrites';
import { handle, handleResult } from '../../../ipc';
import { listHermesMentions, markHermesMentionsSeen } from './hermesMentionIndex';
import { getSessionCrossings } from './hermesAgentStore';
import {
  chatProfile,
  createHermesChat,
  openAgentDm,
  getHermesChatContextBreakdown,
  listHermesChatTools,
  branchHermesChat,
  deleteHermesFailedChat,
  getHermesChatHistory,
  handleHermesChatCancel,
  listHermesChatThreads,
  runHermesHeldTurnNow,
  startHermesChatStream,
} from './hermesChatSessions';
import { getSlotLlmConnection } from '../../onboarding/OpenAiOnboardingStore';
import { resolveRepliesAtOnce, serverOrigin, setRepliesAtOnceOverride } from './workloadLimits';
import { readHtmlPreview } from './htmlPreviewFiles';
import { revealProjectFile, saveReplyToProject } from './hermesReplyFiles';
import {
  listConversationProjectMarks,
  moveConversationsToProject,
  undoProjectMove,
} from './hermesChatProjects';
import {
  clearSessionInferenceOverride,
  getSessionInferenceSnapshot,
  setSessionInferenceOverride,
} from './sessionInference';
import {
  handleHermesChatApprovalReceived,
  handleHermesChatApprovalRespond,
  listPendingApprovals,
} from './hermesApprovalIpc';
import { listParkedCredentialRequests, loginSaveOptionsFor, respondToCredentialRequest } from './hermesCredentialRequests';
import { getLoginSaves } from '../loginSaves/loginSavesRuntime';
import { listParkedClarifyRequests, respondToClarifyRequest } from './hermesClarifyRequests';
import { listWindowTurns } from './hermesRunningTurns';
import { cancelHeldSend } from './heldSends';
import { setTurnLimit } from './workloadScheduler';
import type {
  HermesChatClarifyRespondPayload,
  HermesChatApprovalAckPayload,
  HermesChatApprovalRespondPayload,
  HermesChatCredentialRespondPayload,
  HermesChatCancelPayload,
  HermesChatBranchPayload,
  HermesHtmlPreviewPayload,
  HermesRevealProjectFilePayload,
  HermesSaveReplyPayload,
  HermesChatHistoryPayload,
  HermesChatToolsPayload,
  HermesChatStartPayload,
  HermesCreateHermesChatPayload,
  HermesOpenAgentDmPayload,
} from '../../../../shared/types/hermesChat';
import type {
  HermesMoveToProjectPayload,
  HermesUndoProjectMovePayload,
} from '../../../../shared/types/hermesProjectTypes';
import type {
  HermesSessionInferencePayload,
  HermesSessionInferenceSetPayload,
} from '../../../../shared/types/inference';

export function registerHermesChatHandlers(): void {
  handleResult('hermes-chat:list-threads', async () => listHermesChatThreads());

  handleResult(
    'hermes-chat:create-hermes-chat',
    async (_event, payload?: HermesCreateHermesChatPayload) => createHermesChat(payload)
  );

  handleResult(
    'hermes-chat:move-to-project',
    async (_event, payload: HermesMoveToProjectPayload) => moveConversationsToProject(payload)
  );

  handleResult(
    'hermes-chat:undo-project-move',
    async (_event, payload: HermesUndoProjectMovePayload) => undoProjectMove(payload)
  );

  handle(
    'hermes-chat:project-marks',
    async (_event, payload: { sessionId: string }) =>
      listConversationProjectMarks(payload.sessionId)
  );

  handleResult('hermes-chat:list-mentions', async () => listHermesMentions());

  handleResult('hermes-chat:mark-mentions-seen', async () => markHermesMentionsSeen());

  handle('hermes-chat:running-list', async () => listWindowTurns());

  handleResult(
    'hermes-chat:open-agent-dm',
    async (_event, payload: HermesOpenAgentDmPayload) => openAgentDm(payload)
  );

  handleResult(
    'hermes-chat:save-reply',
    async (event, payload: HermesSaveReplyPayload) => saveReplyToProject(event.sender, payload)
  );

  handleResult(
    'hermes-chat:reveal-project-file',
    async (_event, payload: HermesRevealProjectFilePayload) => revealProjectFile(payload)
  );

  handleResult(
    'hermes-chat:read-html-preview',
    async (_event, payload: HermesHtmlPreviewPayload) => readHtmlPreview(payload)
  );

  handleResult(
    'hermes-chat:branch',
    async (_event, payload: HermesChatBranchPayload) => branchHermesChat(payload)
  );

  handleResult('hermes-chat:delete-failed-chat', async (_event, payload: HermesChatHistoryPayload) =>
    deleteHermesFailedChat(payload.sessionId)
  );

  handleResult(
    'hermes-chat:get-history',
    async (_event, payload: HermesChatHistoryPayload) =>
      getHermesChatHistory(payload.sessionId)
  );

  handleResult(
    'hermes-chat:get-session-inference',
    async (_event, payload: HermesSessionInferencePayload) =>
      getSessionInferenceSnapshot(payload.sessionId)
  );

  handleResult('hermes-chat:get-crossings', async (_event, payload: HermesSessionInferencePayload) => {
    const sessionId = payload?.sessionId?.trim();
    if (!sessionId) return { success: false, error: 'Missing session.' };
    return { success: true, crossings: getSessionCrossings(sessionId) };
  });

  handleResult(
    'hermes-chat:set-session-inference',
    async (_event, payload: HermesSessionInferenceSetPayload) =>
      setSessionInferenceOverride(payload)
  );

  handleResult(
    'hermes-chat:clear-session-inference',
    async (_event, payload: HermesSessionInferencePayload) =>
      clearSessionInferenceOverride(payload.sessionId)
  );

  handleResult('hermes-chat:list-tools', async (_event, payload: HermesChatToolsPayload) =>
    listHermesChatTools(payload.sessionId)
  );

  handleResult(
    'hermes-chat:context-breakdown',
    async (_event, payload: HermesChatHistoryPayload) =>
      getHermesChatContextBreakdown(payload.sessionId)
  );

  handleResult(
    'hermes-chat:start',
    async (event, payload: HermesChatStartPayload) =>
      startHermesChatStream(event.sender, payload)
  );

  handleResult(
    'hermes-chat:cancel',
    async (_event, payload: HermesChatCancelPayload) => handleHermesChatCancel(payload)
  );

  handleResult('hermes-chat:run-now', async (_event, payload: { requestId: string }) => runHermesHeldTurnNow(payload));

  // Not handleResult: null means "too late", which the screen says.
  handle('hermes-chat:cancel-held', async (_event, payload: { requestId: string }) => {
    if (typeof payload?.requestId !== 'string' || !payload.requestId) throw new Error('requestId is required');
    return cancelHeldSend(payload.requestId);
  });

  // Replies at once for the local model server (workload plan Phase 1a); null with no local model.
  handle('workload:replies-at-once', async () => {
    const llm = await getSlotLlmConnection('local');
    return llm ? resolveRepliesAtOnce(llm) : null;
  });

  handle('workload:set-replies-at-once', async (_event, payload: { value: number | null }) => {
    const llm = await getSlotLlmConnection('local');
    if (!llm) return null;
    setRepliesAtOnceOverride(serverOrigin(llm.endpointUrl), payload.value);
    const replies = await resolveRepliesAtOnce(llm);
    setTurnLimit(replies.server, replies.limit);
    return replies;
  });

  handleResult(
    'hermes-chat:approval-respond',
    async (_event, payload: HermesChatApprovalRespondPayload) =>
      handleHermesChatApprovalRespond(payload)
  );

  // Carries a credential value: no logging here or downstream.
  handleResult(
    'hermes-chat:credential-respond',
    async (_event, payload: HermesChatCredentialRespondPayload) =>
      respondToCredentialRequest(payload)
  );

  // Requests still waiting on an answer, so a remounted thread can show them again.
  handle('hermes-chat:credential-pending', async () => listParkedCredentialRequests());

  // Saving a login the agent created to Bitwarden: the card's choice, then each save's note.
  handle('hermes-chat:login-save-options', (_event, rpcRequestId: string) => loginSaveOptionsFor(rpcRequestId));
  handle('hermes-chat:login-saves', async () => getLoginSaves().notes());
  handle('hermes-chat:login-save-retry', async (_event, id: string, unlocked?: boolean) =>
    getLoginSaves().retry(id, unlocked === true)
  );
  handle('hermes-chat:login-save-dismiss', async (_event, id: string) => getLoginSaves().dismiss(id));

  // An agent's questions (Hermes `clarify`): the answers, and what still waits, so a remounted
  // thread shows it again. Answers are the person's words: no logging of them here or downstream.
  handleResult(
    'hermes-chat:clarify-respond',
    async (_event, payload: HermesChatClarifyRespondPayload) => respondToClarifyRequest(payload)
  );
  handle('hermes-chat:clarify-pending', async () => listParkedClarifyRequests());

  // Approvals still waiting on an answer, keyed by chat, so a reopened window can answer them.
  handle('hermes-chat:approval-pending', async (_event, sessionId?: string) =>
    listPendingApprovals(sessionId)
  );

  // Skill writes Hermes staged for the owner's review (CR 0055).
  handle('hermes-chat:skill-write-pending', async (_event, sessionId: string) =>
    listStagedSkillWrites(sessionId, chatProfile(sessionId))
  );
  handle('hermes-chat:skill-write-resolve', async (_event, payload: SkillWriteResolvePayload) =>
    resolveStagedSkillWrite(payload)
  );

  handleResult(
    'hermes-chat:approval-received',
    async (_event, payload: HermesChatApprovalAckPayload) =>
      handleHermesChatApprovalReceived(payload)
  );
}
