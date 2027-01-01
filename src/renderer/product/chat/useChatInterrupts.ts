import { useCallback, useEffect, useRef, useState } from 'react';
import type { SameChat } from './chatIdentity';
import type {
  HermesApprovalChoice,
  HermesChatApprovalEvent,
  HermesChatClarifyRequestEvent,
  HermesChatClarifyRespondPayload,
  HermesChatCredentialRequestEvent,
  HermesChatCredentialRespondPayload,
} from '../../../shared/types/hermesChat';
import { isOwnedRunningTurn, useRunningTurns } from './runningTurns';
import { useHostBridgeApprovals } from './useHostBridgeApprovals';
import { useHostToolsState } from './useHostToolsState';
import { useCodingAccessRequests } from './useCodingAccessRequests';
import { useOnChatSwitch } from './useOnChatSwitch';
import { takeInferenceStatus } from '../../onboarding/inferenceStatus';
import { catalogSlotId } from '../../../shared/providerCatalog';
import { leftMain, usePendingQueue } from './usePendingQueue';
import { useLoginSaveNotes } from './loginSaves';
import { refreshPendingClarify } from './pendingClarify';
import { addSignupOutcome, dismissSignupOutcomes, updateSignupOutcome, useSignupOutcome } from './signupOutcomes';
import {
  skillWriteName,
  type SkillWriteChoice,
  type SkillWriteOutcome,
  type StagedSkillWrite,
} from '../../../shared/skillWrites';


/** A skill write's answer, as the pending queue reads it: only a failure keeps the card. */
export interface SkillWriteResult {
  outcome: SkillWriteOutcome;
  settled: boolean;
  error?: string;
}

export function skillWriteResult(outcome: SkillWriteOutcome): SkillWriteResult {
  return typeof outcome === 'string'
    ? { outcome, settled: true }
    : { outcome, settled: false, error: outcome.failed };
}

/** After a skill write is answered: saved, or Hermes no longer held it. */
export type SkillWriteNote = { kind: 'saved'; name: string } | { kind: 'saved-unnamed' } | { kind: 'gone' };

/** After a login is saved from chat: where it went, with a way to manage it. */
export interface SavedLogin {
  site: string;
  agentSlug: string;
}

/**
 * What waits on the user above the composer: Hermes approvals and credential prompts, host
 * bridge approvals, coding-folder access, plus the saved-login note and the host-tools state.
 */
export function useChatInterrupts({
  sessionId,
  sameChat,
  speakerSlug,
  knownProjectIds,
}: {
  sessionId: string | null;
  sameChat: SameChat;
  /** Whose logins a saved login lands in: the live speaker, else the chat's agent. */
  speakerSlug: string;
  /** The listed projects' ids; a coding-access request for one that's gone is dropped. */
  knownProjectIds?: ReadonlySet<string>;
}) {
  const approvalQueue = usePendingQueue({
    subscribe: ({ add, clear }) => {
      const offApproval = window.electronAPI.hermesChat.onChatApproval(add);
      // Stop, a withdrawal or a dropped socket took it out of main: the card goes with it.
      const offCleared = window.electronAPI.hermesChat.onChatApprovalCleared(({ rpcRequestId }) =>
        clear(rpcRequestId)
      );
      return () => {
        offApproval();
        offCleared();
      };
    },
    // An approval blocks the agent until answered, so main keeps it parked: each mount or switch
    // shows the open chat's, which a reloaded or reopened window would otherwise never see.
    list: sessionId ? () => window.electronAPI.hermesChat.listPendingApprovals(sessionId) : null,
    listKey: sessionId,
    key: (item: HermesChatApprovalEvent) => item.rpcRequestId,
    upsert: withApproval,
    settle: (item: HermesChatApprovalEvent, choice: HermesApprovalChoice) =>
      window.electronAPI.hermesChat.respondApproval({ rpcRequestId: item.rpcRequestId, choice }),
    // Main no longer holds it (answered elsewhere, withdrawn, or its socket dropped): drop the card.
    isSettled: leftMain,
    fallbackError: 'Could not send that answer. Try again.',
  });
  const approvals = approvalQueue.items;
  const ackedApprovalRef = useRef<string | null>(null);
  const credentialQueue = usePendingQueue({
    subscribe: ({ add, clear }) => {
      const offRequest = window.electronAPI.hermesChat.onChatCredentialRequest(add);
      // The agent stopped waiting, or the socket that asked dropped: the card goes with it.
      const offCleared = window.electronAPI.hermesChat.onChatCredentialCleared(({ rpcRequestId }) =>
        clear(rpcRequestId)
      );
      return () => {
        offRequest();
        offCleared();
      };
    },
    // A credential prompt blocks the agent until answered, so it outlives a chat switch: main
    // keeps it parked, and each mount or switch shows whatever is still waiting. The list holds
    // every prompt, so one it leaves out has gone from main.
    list: () => window.electronAPI.hermesChat.listPendingCredentialRequests(),
    listKey: sessionId,
    listCovers: () => true,
    key: (item: HermesChatCredentialRequestEvent) => item.rpcRequestId,
    settle: (item: HermesChatCredentialRequestEvent, answer: Omit<HermesChatCredentialRespondPayload, 'rpcRequestId'>) =>
      window.electronAPI.hermesChat.respondCredentialRequest({ rpcRequestId: item.rpcRequestId, ...answer }),
    // Main no longer holds it (answered elsewhere or timed out): drop the card.
    isSettled: leftMain,
    fallbackError: 'Could not send that. Try again.',
  });
  const credentialRequests = credentialQueue.items;
  const clarifyQueue = usePendingQueue({
    subscribe: ({ add, clear }) => {
      const offRequest = window.electronAPI.hermesChat.onChatClarifyRequest(add);
      const offCleared = window.electronAPI.hermesChat.onChatClarifyCleared(({ rpcRequestId }) =>
        clear(rpcRequestId)
      );
      return () => {
        offRequest();
        offCleared();
      };
    },
    // The agent's turn waits on the answers, so main keeps the questions parked: each mount or
    // switch shows what is still waiting. The list holds every chat's, so one it leaves out is gone.
    list: () => window.electronAPI.hermesChat.listPendingClarifyRequests(),
    listKey: sessionId,
    listCovers: () => true,
    key: (item: HermesChatClarifyRequestEvent) => item.rpcRequestId,
    settle: (item: HermesChatClarifyRequestEvent, answers: HermesChatClarifyRespondPayload['answers']) =>
      window.electronAPI.hermesChat.respondClarifyRequest({ rpcRequestId: item.rpcRequestId, answers }),
    // Main no longer holds it (timed out or withdrawn): drop the card.
    isSettled: leftMain,
    fallbackError: 'Could not send your answers. Try again.',
  });
  const skillWriteQueue = usePendingQueue({
    subscribe: ({ add, clear }) => {
      const offWrite = window.electronAPI.hermesChat.onSkillWrite(add);
      const offCleared = window.electronAPI.hermesChat.onSkillWriteCleared(({ pendingId }) => clear(pendingId));
      return () => {
        offWrite();
        offCleared();
      };
    },
    // Hermes keeps a staged write until it is answered, and main matches its list to Hermes's:
    // each mount or switch shows the open chat's, so one of its writes the list leaves out is gone.
    list: sessionId ? () => window.electronAPI.hermesChat.listStagedSkillWrites(sessionId) : null,
    listKey: sessionId,
    listCovers: (item: StagedSkillWrite) => Boolean(sessionId) && sameChat(item.sessionId, sessionId as string),
    key: (item: StagedSkillWrite) => item.pendingId,
    settle: async (item: StagedSkillWrite, choice: SkillWriteChoice) =>
      skillWriteResult(
        await window.electronAPI.hermesChat.resolveSkillWrite({ pendingId: item.pendingId, choice })
      ),
    isSettled: (result: SkillWriteResult) => result.settled,
    fallbackError: 'Could not reach Hermes. Try again.',
  });
  const [skillWriteNote, setSkillWriteNote] = useState<SkillWriteNote | null>(null);
  // The queue has one error; it belongs to the write last answered, not to whatever card shows.
  const [answeredWrite, setAnsweredWrite] = useState<string | null>(null);
  const [savedLogin, setSavedLogin] = useState<SavedLogin | null>(null);
  // What was entered on a credential card went nowhere: main no longer held the request.
  const [credentialUnsent, setCredentialUnsent] = useState(false);
  const shownChatRef = useRef<string | null>(sessionId);
  const signupOutcome = useSignupOutcome(sessionId, sameChat);
  const [makeDefaultError, setMakeDefaultError] = useState<string | null>(null);
  // Bumped when the thread shows another chat, so an answer still in flight can't leave its
  // notice in the new one.
  const chatEpochRef = useRef(0);
  const runningTurns = useRunningTurns();
  const hostApprovals = useHostBridgeApprovals();
  const hostTools = useHostToolsState();
  const codingAccess = useCodingAccessRequests(sessionId, sameChat, knownProjectIds);


  // Approvals and questions reach every window for every chat; keep them all (the chat waits on
  // its answer) and show only the open chat's. A new chat has no id yet, so it takes its own turn's.
  const inThisChat = (item: { sessionId: string }) => {
    if (sessionId) return sameChat(item.sessionId, sessionId);
    return runningTurns.some(
      (turn) =>
        isOwnedRunningTurn(turn.requestId) && turn.sessionIds.some((id) => sameChat(id, item.sessionId))
    );
  };
  const chatApprovals = approvals.filter(inThisChat);
  const approval = chatApprovals[0] ?? null;
  const chatClarifyRequests = clarifyQueue.items.filter(inThisChat);
  const clarifyRequest = chatClarifyRequests[0] ?? null;
  const credentialRequest = credentialRequests[0] ?? null;
  const loginSaves = useLoginSaveNotes();
  const loginSave = loginSaves.find((note) => note.chats.some((id) => inThisChat({ sessionId: id }))) ?? null;
  // The saved note this chat is showing; it goes once the person moves on.
  const shownSavedRef = useRef<string | null>(null);
  const chatSkillWrites = skillWriteQueue.items.filter(inThisChat);
  const skillWrite = chatSkillWrites[0] ?? null;

  useEffect(() => {
    if (!approval) return;
    if (ackedApprovalRef.current === approval.rpcRequestId) return;
    ackedApprovalRef.current = approval.rpcRequestId;
    void window.electronAPI.hermesChat.ackApproval({
      sessionId: approval.sessionId,
      approvalRequestId: approval.approvalRequestId,
    });
  }, [approval]);

  const clearApprovalError = approvalQueue.clearError;
  useEffect(() => clearApprovalError(), [approval?.rpcRequestId, clearApprovalError]);

  const { respond: respondToApproval } = approvalQueue;
  const respondApproval = useCallback(
    async (choice: HermesApprovalChoice) => {
      if (!approval) return;
      await respondToApproval(approval, choice);
    },
    [approval, respondToApproval]
  );

  const { respond: respondToCredential } = credentialQueue;
  const respondCredential = useCallback(
    async (answer: Omit<HermesChatCredentialRespondPayload, 'rpcRequestId'>) => {
      if (!credentialRequest) return;
      const epoch = chatEpochRef.current;
      const chat = shownChatRef.current;
      const result = await respondToCredential(
        credentialRequest,
        answer.bitwarden ? { ...answer, bitwarden: { ...answer.bitwarden, chat } } : answer
      );
      if (result.signupConnect) {
        addSignupOutcome({ chat, askedBy: credentialRequest.sessionId, outcome: result.signupConnect });
        if (epoch === chatEpochRef.current) setMakeDefaultError(null);
      }
      if (epoch !== chatEpochRef.current) return;
      // A skip or decline has nothing to lose, so only an answer that carried something is mentioned.
      setCredentialUnsent(result.errorCode === 'not-pending' && Object.keys(answer).length > 0);
      if (result.success && credentialRequest.kind === 'vault.save_login' && answer.login) {
        setSavedLogin({
          site: credentialRequest.site ?? credentialRequest.origin ?? 'this site',
          agentSlug: speakerSlug,
        });
      }
    },
    [credentialRequest, respondToCredential, speakerSlug]
  );

  const { respond: respondToClarify } = clarifyQueue;
  const respondClarify = useCallback(
    async (answers: HermesChatClarifyRespondPayload['answers']) => {
      if (!clarifyRequest) return;
      await respondToClarify(clarifyRequest, answers);
      // Main sends no notice for an answered question; the waiting marks read its list again.
      void refreshPendingClarify();
    },
    [clarifyRequest, respondToClarify]
  );
  const clearClarifyError = clarifyQueue.clearError;
  useEffect(() => clearClarifyError(), [clarifyRequest?.rpcRequestId, clearClarifyError]);

  const { respond: respondToSkillWrite } = skillWriteQueue;
  const respondSkillWrite = useCallback(
    async (choice: SkillWriteChoice) => {
      if (!skillWrite) return;
      const epoch = chatEpochRef.current;
      setAnsweredWrite(skillWrite.pendingId);
      const result = await respondToSkillWrite(skillWrite, choice);
      if (epoch !== chatEpochRef.current) return;
      if (result.outcome === 'saved') {
        const name = skillWriteName(skillWrite);
        setSkillWriteNote(name ? { kind: 'saved', name } : { kind: 'saved-unnamed' });
      } else if (result.outcome === 'gone') {
        setSkillWriteNote({ kind: 'gone' });
      } else if (result.outcome === 'discarded') {
        setSkillWriteNote(null);
      }
    },
    [skillWrite, respondToSkillWrite]
  );
  const clearSkillWriteError = skillWriteQueue.clearError;
  useEffect(() => clearSkillWriteError(), [skillWrite?.pendingId, clearSkillWriteError]);
  const dismissSkillWriteNote = useCallback(() => setSkillWriteNote(null), []);

  // A new chat's first send adopting its id keeps the saved-login notice that send led to.
  useOnChatSwitch(sessionId, sameChat, () => {
    chatEpochRef.current += 1;
    credentialQueue.clearError();
    if (shownSavedRef.current) void window.electronAPI.hermesChat.dismissLoginSave(shownSavedRef.current);
    setSavedLogin(null);
    setCredentialUnsent(false);
    setSkillWriteNote(null);
    shownChatRef.current = sessionId;
    setMakeDefaultError(null);
  });

  // After the switch above, so it still names the note of the chat being left.
  const savedId = loginSave?.state === 'saved' ? loginSave.id : null;
  useEffect(() => {
    shownSavedRef.current = savedId;
  }, [savedId]);

  const dismissSavedLogin = useCallback(() => setSavedLogin(null), []);
  const dismissCredentialUnsent = useCallback(() => setCredentialUnsent(false), []);

  const dismissSignupConnect = useCallback(() => {
    dismissSignupOutcomes(sessionId, sameChat);
    setMakeDefaultError(null);
  }, [sessionId, sameChat]);

  const makeSignupDefault = useCallback(async () => {
    if (!signupOutcome?.outcome.ok) return;
    const { outcome } = signupOutcome;
    const epoch = chatEpochRef.current;
    setMakeDefaultError(null);
    let failure: string | null = null;
    try {
      const result = await window.electronAPI.onboarding.setAppDefault({
        slot: catalogSlotId(outcome.catalogId),
      });
      if (result.success) await takeInferenceStatus(result);
      else failure = result.error ?? 'Unable to make this the default.';
    } catch {
      failure = 'Unable to make this the default.';
    }
    if (!failure) updateSignupOutcome(signupOutcome, { ...outcome, isDefault: true });
    else if (epoch === chatEpochRef.current) setMakeDefaultError(failure);
  }, [signupOutcome]);

  return {
    approval,
    chatApprovals,
    approvalBusy: approvalQueue.busy,
    approvalError: approvalQueue.error,
    respondApproval,
    credentialRequest,
    credentialRequests,
    credentialBusy: credentialQueue.busy,
    credentialError: credentialQueue.error,
    respondCredential,
    credentialUnsent,
    dismissCredentialUnsent,
    clarifyRequest,
    chatClarifyRequests,
    clarifyBusy: clarifyQueue.busy,
    clarifyError: clarifyQueue.error,
    respondClarify,
    savedLogin,
    dismissSavedLogin,
    loginSave,
    signupConnect: signupOutcome?.outcome ?? null,
    makeDefaultError,
    dismissSignupConnect,
    makeSignupDefault,
    hostApprovals,
    hostTools,
    codingAccess,
    skillWrite,
    chatSkillWrites,
    skillWriteBusy: skillWriteQueue.busy,
    skillWriteError: skillWrite && answeredWrite === skillWrite.pendingId ? skillWriteQueue.error : null,
    respondSkillWrite,
    skillWriteNote,
    dismissSkillWriteNote,
  };
}

export type ChatInterrupts = ReturnType<typeof useChatInterrupts>;

/**
 * Add or update an approval. Hermes can deliver one approval twice (live, and replayed from its
 * queue under a `pending:` id); the later copy replaces the earlier, so it shows once.
 */
function withApproval(
  list: HermesChatApprovalEvent[],
  event: HermesChatApprovalEvent
): HermesChatApprovalEvent[] {
  const same = (item: HermesChatApprovalEvent) =>
    item.rpcRequestId === event.rpcRequestId ||
    (item.sessionId === event.sessionId && item.approvalRequestId === event.approvalRequestId);
  return list.some(same) ? list.map((item) => (same(item) ? event : item)) : [...list, event];
}
