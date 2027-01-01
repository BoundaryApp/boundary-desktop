import React from 'react';
import { Button } from '@boundaryapp/ui/button';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { ApprovalInterrupt } from './ApprovalInterrupt';
import { CodingAccessInterrupt } from './CodingAccessInterrupt';
import { SkillWriteInterrupt } from './SkillWriteInterrupt';
import { CaptureSecretInterrupt } from './CaptureSecretInterrupt';
import { CreateLoginInterrupt } from './CreateLoginInterrupt';
import { CredentialInterrupt } from './CredentialInterrupt';
import { ClarifyInterrupt } from './ClarifyInterrupt';
import { SignupConnectNotice } from './SignupConnectNotice';
import { LoginSaveNotice } from './LoginSaveNotice';
import { HostBridgeApproval } from './HostBridgeApproval';
import { InfoTip } from '@boundaryapp/ui/info-tip';
import { openSettings } from '../settingsNavigation';
import type { ChatInterrupts } from './useChatInterrupts';
import { APP_NAME } from '../../../shared/buildIdentity';
import { useStackCapability } from '../stackCapabilities';
import { YOUR_HOST } from '../thisHost';

/**
 * The one thing above the composer that waits on the user, most urgent first: a credential
 * prompt, a Hermes approval, the agent's questions, a host bridge approval, coding-folder
 * access, a skill the agent wants to save; else the unsent-answer, saved-skill, saved-login, Bitwarden-save or host-tools note.
 */
export const ThreadInterrupts: React.FC<{
  interrupts: ChatInterrupts;
  projects: HermesProjectRecord[];
  /** Sends a short follow-up turn (coding access granted). */
  onFollowUp: (text: string) => void;
  /**
   * Set in the desktop panel (ADR 0058 §14): a prompt that doesn't fit 384 pixels shows a line
   * that opens the chat in the app window instead.
   */
  onOpenInWindow?: () => void;
  /** The text of that line's link. The in-window agent window opens Chat, so it says so. */
  openInWindowLabel?: string;
  /** Who is speaking in this chat, named on the agent's questions. */
  askerName?: string;
}> = ({
  interrupts,
  projects,
  onFollowUp,
  onOpenInWindow,
  openInWindowLabel = `Answer in ${APP_NAME}’s window`,
  askerName,
}) => {
  const {
    approval,
    chatApprovals,
    credentialRequest,
    credentialRequests,
    clarifyRequest,
    chatClarifyRequests,
    savedLogin,
    loginSave,
    hostApprovals,
    hostTools,
    codingAccess,
    skillWrite,
    chatSkillWrites,
    skillWriteNote,
  } = interrupts;
  // Without hostCallbacks (a stack on another computer) the host bridge never starts, so the
  // tools stay off and a restart can't change that. Settings › Computer access says why.
  const stackReachesHere = useStackCapability('hostCallbacks');
  if (credentialRequest) {
    const Card =
      credentialRequest.kind === 'vault.create_login'
        ? CreateLoginInterrupt
        : credentialRequest.kind === 'vault.capture_secret'
          ? CaptureSecretInterrupt
          : CredentialInterrupt;
    return (
      <Card
        request={credentialRequest}
        queueSize={credentialRequests.length + chatApprovals.length + chatClarifyRequests.length}
        busy={interrupts.credentialBusy}
        error={interrupts.credentialError}
        onRespond={(answer) => void interrupts.respondCredential(answer)}
      />
    );
  }
  if (approval) {
    return (
      <ApprovalInterrupt
        approval={approval}
        queueSize={chatApprovals.length + chatClarifyRequests.length}
        busy={interrupts.approvalBusy}
        error={interrupts.approvalError}
        onRespond={(choice) => void interrupts.respondApproval(choice)}
      />
    );
  }
  if (clarifyRequest) {
    return (
      <ClarifyInterrupt
        request={clarifyRequest}
        askerName={askerName}
        queueSize={chatClarifyRequests.length}
        busy={interrupts.clarifyBusy}
        error={interrupts.clarifyError}
        onRespond={(answers) => void interrupts.respondClarify(answers)}
      />
    );
  }
  if (hostApprovals.approval) {
    return (
      <HostBridgeApproval
        approval={hostApprovals.approval}
        queueSize={hostApprovals.queueSize}
        busy={hostApprovals.busy}
        onRespond={(choice) => void hostApprovals.respond(choice)}
      />
    );
  }
  if (codingAccess.request && onOpenInWindow) {
    // Its folder rows and picker need the app window's width.
    return (
      <div className="wb-host-tools-note" role="status">
        This chat wants to work in a folder on {YOUR_HOST}.{' '}
        <button type="button" className="wb-saved-login-link" onClick={onOpenInWindow}>
          {openInWindowLabel}
        </button>
      </div>
    );
  }
  if (codingAccess.request) {
    const request = codingAccess.request;
    return (
      <CodingAccessInterrupt
        request={request}
        projectName={projects.find((project) => project.id === request.projectId)?.name ?? null}
        queueSize={codingAccess.queueSize}
        onResolved={(followUp) => {
          codingAccess.resolve(request);
          // One short, visible turn so Hermes retries in the folder it can now reach.
          if (followUp) onFollowUp(followUp);
        }}
      />
    );
  }
  if (skillWrite && onOpenInWindow) {
    // Its full text needs the app window's width.
    return (
      <div className="wb-host-tools-note" role="status">
        This chat wants to save a skill.{' '}
        <button type="button" className="wb-saved-login-link" onClick={onOpenInWindow}>
          {openInWindowLabel}
        </button>
      </div>
    );
  }
  if (skillWrite) {
    return (
      <SkillWriteInterrupt
        write={skillWrite}
        queueSize={chatSkillWrites.length}
        busy={interrupts.skillWriteBusy}
        error={interrupts.skillWriteError}
        onRespond={(choice) => void interrupts.respondSkillWrite(choice)}
      />
    );
  }
  if (interrupts.credentialUnsent) {
    return (
      <div className="wb-saved-login" role="status">
        <span>The agent was no longer waiting for that, so your answer was not sent.</span>
        <Button
          type="button"
          variant="quiet"
          size="icon-xs"
          aria-label="Dismiss"
          onClick={interrupts.dismissCredentialUnsent}
        >
          ×
        </Button>
      </div>
    );
  }
  if (skillWriteNote) {
    return (
      <div className="wb-saved-login" role="status">
        <span>
          {skillWriteNote.kind === 'saved' ? (
            <>
              Saved {skillWriteNote.name}. Type <span className="mono">/{skillWriteNote.name}</span> in a
              new chat to use it.
            </>
          ) : skillWriteNote.kind === 'saved-unnamed' ? (
            'Saved the skill.'
          ) : (
            'That skill write is no longer waiting in Hermes, so there was nothing to save or discard.'
          )}
        </span>
        <Button
          type="button"
          variant="quiet"
          size="icon-xs"
          aria-label="Dismiss"
          onClick={interrupts.dismissSkillWriteNote}
        >
          ×
        </Button>
      </div>
    );
  }
  if (savedLogin) {
    return (
      <div className="wb-saved-login" role="status">
        <span>
          Saved the login for <span className="mono">{savedLogin.site}</span>. The model never saw
          the password.
        </span>
        <button
          type="button"
          className="wb-saved-login-link"
          onClick={() => {
            openSettings({ tab: 'passwords', agentSlug: savedLogin.agentSlug });
            interrupts.dismissSavedLogin();
          }}
        >
          Manage in Passwords &amp; Logins
        </button>
        <Button
          type="button"
          variant="quiet"
          size="icon-xs"
          aria-label="Dismiss"
          onClick={interrupts.dismissSavedLogin}
        >
          ×
        </Button>
      </div>
    );
  }
  if (loginSave) {
    return (
      <LoginSaveNotice
        key={loginSave.id}
        note={loginSave}
        onRetry={(unlocked) => void window.electronAPI.hermesChat.retryLoginSave(loginSave.id, unlocked)}
        onDismiss={() => void window.electronAPI.hermesChat.dismissLoginSave(loginSave.id)}
      />
    );
  }
  if (interrupts.signupConnect) {
    return (
      <SignupConnectNotice
        outcome={interrupts.signupConnect}
        makeDefaultError={interrupts.makeDefaultError}
        onMakeDefault={() => void interrupts.makeSignupDefault()}
        onDismiss={interrupts.dismissSignupConnect}
      />
    );
  }
  if (hostTools === 'stopped') {
    return (
      <div className="wb-host-tools-note" role="status">
        Computer access is stopped. Turn it back on in Settings → Computer access.{' '}
        <button
          type="button"
          className="wb-saved-login-link"
          onClick={() => openSettings({ tab: 'access' })}
        >
          Open Computer access
        </button>
      </div>
    );
  }
  if ((hostTools === 'waiting' || hostTools === 'off') && stackReachesHere) {
    // Hermes retries a missing MCP server only every few minutes, so the chat can be ready
    // well before Boundary's tools are. Say so rather than let Hermes improvise.
    return (
      <div className="wb-host-tools-note" role="status">
        {hostTools === 'waiting'
          ? `Connecting Hermes to ${APP_NAME}'s tools…`
          : `${APP_NAME}'s tools aren't running. Restart ${APP_NAME} to try again.`}
        <InfoTip label={`${APP_NAME}'s tools`}>
          {hostTools === 'waiting'
            ? "Until then Hermes can't send notifications, open links or use your files and clipboard. This usually takes a few seconds, but can take a few minutes on an older stack."
            : "Until they are, Hermes can't send notifications, open links or use your files and clipboard."}
        </InfoTip>
      </div>
    );
  }
  return null;
};
