import React, { useState } from 'react';
import type { StackInstallJobState, StackLocationCheck } from '../../shared/types/stackLocation';
import {
  BITWARDEN_LOCAL_CA_NEED,
  TWENTY_CRM_INIT_NEED,
  type LocalStackUpgradeResult,
  type StackUpgradeNeed,
} from '../../shared/types/assistantStack';
import { APP_NAME } from '../../shared/buildIdentity';
import { Callout } from '../components/ui/alert';
import { Button } from '../components/ui/button';
import { Checkbox } from '../components/ui/checkbox';
import { ChoiceRow } from '../components/ui/choice-row';
import { StepListRow } from '../components/ui/step-list';
import { useCopyText } from '../components/ui/ownerDocument';
import { useSheetAction } from '../components/ui/use-sheet-action';

/** `v0.3.17` as the page shows it. */
export const shownVersion = (version: string) => version.replace(/^v/, '');

/** The command that prints a host's ed25519 key fingerprint, to compare with the one offered. */
const HOST_KEY_COMMAND = 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub';

const Mono: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="font-mono text-xs break-all">{children}</span>
);

/** A command in a code line with a **Copy** button beside it. */
export const CopyCommand: React.FC<{ command: string }> = ({ command }) => {
  const copyText = useCopyText();
  const [failed, setFailed] = useState(false);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 font-mono text-xs break-all">{command}</code>
        <Button variant="secondary" type="button" onClick={() => void copyText(command).then((done) => setFailed(!done))}>
          Copy
        </Button>
      </div>
      {failed ? <p className="text-xs text-danger">Couldn’t copy the command.</p> : null}
    </div>
  );
};

const Actions: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="wb-callout-actions flex flex-wrap gap-2">{children}</div>
);

const CheckAgain: React.FC<{ onCheck: () => void }> = ({ onCheck }) => (
  <Actions>
    <Button variant="secondary" type="button" onClick={onCheck}>
      Check again
    </Button>
  </Actions>
);

const FAILURE_TITLES: Record<Exclude<Extract<StackLocationCheck, { kind: 'failed' }>['reason'], 'invalid'>, (label: string) => string> = {
  connect_failed: (label) => `Can’t connect to ${label}`,
  auth_failed: (label) => `${label} didn’t accept the sign-in`,
  key_unavailable: (label) => `Can’t sign in to ${label}`,
  not_a_stack: () => 'That folder isn’t an agent stack',
  host_failed: (label) => `The agent stack on ${label} didn’t open`,
  listener_not_found: () => 'No listener answers to that key',
  listener_unreachable: (label) => `Can’t reach the listener for ${label}`,
  listener_refused: (label) => `The listener for ${label} didn’t let this computer in`,
};

export interface CheckCalloutProps {
  check: StackLocationCheck;
  /** True when the stored location is another computer, so switching leaves that one. */
  fromRemoteLabel: string | null;
  switching: boolean;
  onCheck: () => void;
  onConfirmKey: (fingerprint: string) => void;
  onCancel: () => void;
  onInstall: (kind: 'install' | 'upgrade', leaveOutModels: boolean) => void;
  onSwitch: () => void;
  /** The command that lets this computer into a listener; shown when the listener refuses it. */
  allowCommand?: string;
}

/** What **Check connection** found, under the form, with the buttons that act on it. */
export const CheckCallout: React.FC<CheckCalloutProps> = ({
  check,
  fromRemoteLabel,
  switching,
  onCheck,
  onConfirmKey,
  onCancel,
  onInstall,
  onSwitch,
  allowCommand,
}) => {
  const [leaveOutModels, setLeaveOutModels] = useState(false);
  switch (check.kind) {
    case 'host_key_unconfirmed':
      return (
        <Callout variant="warn" layout="stacked">
          <p>
            <b>Is this {check.host}?</b>
          </p>
          <p>It offered this host key:</p>
          <Mono>{check.fingerprint}</Mono>
          <p className="text-fg-muted">To check, run this on that computer and compare:</p>
          <Mono>{HOST_KEY_COMMAND}</Mono>
          <Actions>
            <Button variant="primary" type="button" onClick={() => onConfirmKey(check.fingerprint)}>
              It matches, connect
            </Button>
            <Button variant="secondary" type="button" onClick={onCancel}>
              Cancel
            </Button>
          </Actions>
        </Callout>
      );
    case 'host_key_changed':
      return (
        <Callout variant="destructive" layout="stacked">
          <p>
            <b>{check.host}’s host key changed</b>
          </p>
          <p>
            <span className="text-fg-muted">Confirmed:</span> <Mono>{check.confirmed}</Mono>
          </p>
          <p>
            <span className="text-fg-muted">Now offers:</span> <Mono>{check.fingerprint}</Mono>
          </p>
          <p>
            It may have been reinstalled, or something is in the way. {APP_NAME} won’t connect until you trust the
            new key.
          </p>
          <Actions>
            <Button variant="secondary" type="button" onClick={() => onConfirmKey(check.fingerprint)}>
              Trust the new key
            </Button>
          </Actions>
        </Callout>
      );
    case 'needs_install':
      return (
        <Callout variant="info" layout="stacked">
          <p>
            <b>There’s no agent stack in {check.folder}</b>
          </p>
          <p>
            Install {shownVersion(check.version)} there? {APP_NAME} downloads it here, checks it and copies it over.
            That computer needs Docker.
          </p>
          <Actions>
            <Button variant="primary" type="button" onClick={() => onInstall('install', false)}>
              Install
            </Button>
          </Actions>
        </Callout>
      );
    case 'needs_upgrade':
      if (check.checkout) {
        return (
          <Callout variant="warn" layout="stacked">
            <p>{check.message}</p>
            <CheckAgain onCheck={onCheck} />
          </Callout>
        );
      }
      return (
        <Callout variant="info" layout="stacked">
          <p>
            <b>
              The stack there is {check.found ? shownVersion(check.found) : 'an unknown version'}; this {APP_NAME} needs{' '}
              {shownVersion(check.version)}
            </b>
          </p>
          <p>The upgrade stops it, backs it up on that computer and starts the new version.</p>
          <ChoiceRow
            control={<Checkbox checked={leaveOutModels} onChange={(event) => setLeaveOutModels(event.target.checked)} />}
            title="Leave downloaded models out of the backup"
            description="They can be downloaded again."
          />
          <Actions>
            <Button variant="primary" type="button" onClick={() => onInstall('upgrade', leaveOutModels)}>
              Upgrade
            </Button>
          </Actions>
        </Callout>
      );
    case 'not_answering':
      return (
        <Callout variant="destructive" layout="stacked">
          <p>
            <b>The stack on {check.host} isn’t answering</b>
          </p>
          <p>Start it there (make up in its folder), then check again.</p>
          <CheckAgain onCheck={onCheck} />
        </Callout>
      );
    case 'ready':
      return (
        <Callout variant="ok" layout="stacked">
          <p>
            <b>The stack on {check.host} is running</b>
          </p>
          <p>
            {fromRemoteLabel === check.host
              ? `Switching saves these settings and reconnects to ${check.host}.`
              : fromRemoteLabel
              ? `Switching disconnects from ${fromRemoteLabel} and connects to this one.`
              : 'Switching stops the agent stack on this computer and connects to that one.'}{' '}
            Chats you have open reload with that computer’s history.
          </p>
          <Actions>
            <Button variant="primary" type="button" disabled={switching} onClick={onSwitch}>
              {switching ? 'Switching…' : `Switch to ${check.host}`}
            </Button>
            <Button variant="secondary" type="button" disabled={switching} onClick={onCancel}>
              Not now
            </Button>
          </Actions>
        </Callout>
      );
    case 'failed':
      if (check.reason === 'invalid') {
        return (
          <Callout variant="warn">
            <p>{check.message}</p>
          </Callout>
        );
      }
      return (
        <Callout variant="destructive" layout="stacked">
          <p>
            <b>{FAILURE_TITLES[check.reason](check.label)}</b>
          </p>
          <p className="break-words">{check.message}</p>
          {check.reason === 'listener_refused' && allowCommand ? (
            <>
              <p className="text-fg-muted">Run this on that computer to let this computer in:</p>
              <CopyCommand command={allowCommand} />
            </>
          ) : null}
          <CheckAgain onCheck={onCheck} />
        </Callout>
      );
  }
};

/** `needs_user` or notice entries from the stack's upgrade hooks, each with its release. */
const VersionedList: React.FC<{ title: string; items: { message: string; version: string }[] }> = ({ title, items }) =>
  items.length ? (
    <div>
      <p>
        <b>{title}</b>
      </p>
      <ul className="m-0 list-disc pl-5">
        {items.map((item, index) => (
          <li key={index}>
            {item.message} <span className="text-fg-muted">({shownVersion(item.version)})</span>
          </li>
        ))}
      </ul>
    </div>
  ) : null;

/** An install or upgrade on another computer: its steps while it runs, then what it left. */
export const InstallJobCallout: React.FC<{
  job: StackInstallJobState;
  onStop: () => void;
  onCheck: () => void;
  onGiveUp: () => void;
  onRetry: () => void;
}> = ({ job, onStop, onCheck, onGiveUp, onRetry }) => {
  const verb = job.kind === 'install' ? 'Installing' : 'Upgrading';
  if (job.phase === 'running') {
    return (
      <Callout variant="info" layout="stacked" role="status">
        <p>
          <b>
            {verb} the stack on {job.host}
          </b>
        </p>
        <ol className="m-0 w-full list-none p-0" aria-label={`${verb} steps`}>
          {job.steps.map((step) => (
            <StepListRow
              key={step.id}
              look={step.status === 'done' ? 'done' : step.status === 'running' ? 'run' : 'pending'}
              name={step.label}
              detail={step.status === 'running' ? step.detail : undefined}
            />
          ))}
        </ol>
        {job.waiting === 'connection' ? (
          <>
            {job.reconnecting ? <p>Reconnecting to {job.host} (attempt {job.reconnecting.attempts + 1})…</p> : null}
            <Actions>
              <Button variant="secondary" type="button" onClick={onGiveUp}>
                Give up
              </Button>
            </Actions>
          </>
        ) : null}
        <p className="text-fg-muted">Keeps going on that computer if you close {APP_NAME}.</p>
        {job.stoppable ? (
          <>
            <p>No new step for 10 minutes. Stopping midway isn’t undone: the stack stays as the stopped step left it.</p>
            <Actions>
              <Button variant="danger" type="button" onClick={onStop}>
                Stop
              </Button>
            </Actions>
          </>
        ) : null}
      </Callout>
    );
  }
  if (job.phase === 'done' && job.result) {
    return (
      <Callout variant="ok" layout="stacked">
        <p>
          <b>
            {job.kind === 'install' ? 'Installed' : 'Upgraded to'} {shownVersion(job.result.version)}
          </b>
        </p>
        <VersionedList title="Needs you" items={job.result.needsUser} />
        <VersionedList title="What changed" items={job.result.notices} />
        {job.result.note ? <p className="text-fg-muted">{job.result.note}</p> : null}
      </Callout>
    );
  }
  const error = job.error;
  const failedStep = error?.step ? job.steps.find((s) => s.id === error.step)?.label ?? error.step : null;
  return (
    <Callout variant="destructive" layout="stacked">
      <p>
        <b>
          The {job.kind === 'install' ? 'install' : 'upgrade'} on {job.host} didn’t finish
        </b>
      </p>
      <p className="break-words">{error?.message}</p>
      {failedStep ? <p>Failed at: {failedStep}</p> : null}
      {error?.logTail.length ? (
        <pre className="m-0 max-h-40 w-full overflow-auto font-mono text-xs whitespace-pre-wrap">{error.logTail.join('\n')}</pre>
      ) : null}
      {error?.rolledBack ? <p>The previous version was put back and started.</p> : null}
      {error?.backup ? (
        <p>
          Backup on that computer: <Mono>{error.backup}</Mono>
        </p>
      ) : null}
      {error?.runFolder ? (
        <p>
          The run’s files are on that computer in <Mono>{error.runFolder}</Mono>
        </p>
      ) : null}
      {job.waiting === 'answer' ? (
        <Actions>
          <Button variant="primary" type="button" onClick={onRetry}>
            Try again
          </Button>
          <Button variant="secondary" type="button" onClick={onGiveUp}>
            Give up
          </Button>
        </Actions>
      ) : (
        <CheckAgain onCheck={onCheck} />
      )}
    </Callout>
  );
};

/** What Boundary says, in place of the stack's `make` hint, for an entry it can do itself. */
const BOUNDARY_NEEDS: Record<string, { text: string; action: string; running: string }> = {
  [TWENTY_CRM_INIT_NEED]: {
    text:
      'Twenty moved to a new version. Update it so the agent’s read-only access to your CRM covers every kind of record. ' +
      'This replaces the agent’s own Twenty keys and restarts the agent, which pauses chats for a minute. Keys you shared with Circle members keep working.',
    action: 'Update Twenty',
    running: 'Updating Twenty…',
  },
  [BITWARDEN_LOCAL_CA_NEED]: {
    text:
      'Your local web vault moved to https://vaultwarden.localhost, and its certificate doesn’t cover that address. ' +
      'Replacing it restarts the vault for a moment, then adds the new certificate to your keychain as trusted, which macOS asks your password for. ' +
      'The certificate covers only the vault’s own addresses.',
    action: 'Replace certificate',
    running: 'Replacing certificate…',
  },
};

const NeedItem: React.FC<{
  need: StackUpgradeNeed;
  onResolve?: (id: string) => Promise<string | null>;
}> = ({ need, onResolve }) => {
  const { busy: running, error, setError, run: runAction } = useSheetAction();
  const known = onResolve ? BOUNDARY_NEEDS[need.id] : undefined;
  if (!known || !onResolve) {
    return (
      <li>
        {need.message} <span className="text-fg-muted">({shownVersion(need.version)})</span>
      </li>
    );
  }
  const run = () => {
    void runAction(() => onResolve(need.id)).then((failure) => {
      if (failure) setError(failure);
    });
  };
  return (
    <li>
      {known.text} <span className="text-fg-muted">({shownVersion(need.version)})</span>
      <Actions>
        <Button variant="primary" type="button" disabled={running} onClick={run}>
          {running ? known.running : known.action}
        </Button>
      </Actions>
      {error ? <p className="break-words text-danger">{error}</p> : null}
    </li>
  );
};

/**
 * What the stack's upgrade hooks left after a pin move on this computer, as the remote install
 * job shows it: what the user must do, then what changed. An entry Boundary can do itself gets a
 * button (`onResolve` resolves with an error message, or null once it's done).
 */
export const LocalUpgradeCallout: React.FC<{
  result: LocalStackUpgradeResult;
  onDismiss: () => void;
  onResolve?: (id: string) => Promise<string | null>;
}> = ({ result, onDismiss, onResolve }) => (
  <Callout variant={result.needsUser.length ? 'warn' : 'info'} layout="stacked">
    <p>
      <b>
        Your tools moved from {shownVersion(result.from)} to {shownVersion(result.to)}
      </b>
    </p>
    {result.needsUser.length ? (
      <div>
        <p>
          <b>Needs you</b>
        </p>
        <ul className="m-0 list-disc pl-5">
          {result.needsUser.map((need, index) => (
            <NeedItem key={`${need.id}-${index}`} need={need} onResolve={onResolve} />
          ))}
        </ul>
      </div>
    ) : null}
    <VersionedList title="What changed" items={result.notices} />
    <Actions>
      <Button variant="secondary" type="button" onClick={onDismiss}>
        Dismiss
      </Button>
    </Actions>
  </Callout>
);
