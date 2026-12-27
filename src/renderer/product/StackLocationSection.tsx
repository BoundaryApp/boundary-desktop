import React, { useId, useState } from 'react';
import type { AssistantStackLifecyclePhase } from '../../shared/types/assistantStack';
import { STACK_LISTENER_SETUP_COMMAND } from '../../shared/stackListenerCommand';
import { sshLocationLabel } from '../../shared/types/stackHostLocation';
import { remoteStackMissingFeatures } from '../../shared/types/stackLocation';
import { SettingsSection } from '../components/settings/SettingsSection';
import { Callout } from '../components/ui/alert';
import { Button } from '../components/ui/button';
import { ChoiceGroup } from '../components/ui/choice-group';
import { ChoiceRow } from '../components/ui/choice-row';
import { Field } from '../components/ui/field';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { Radio } from '../components/ui/radio';
import { RunningNotice, useRestartWhenIdle } from './assistantRestart';
import { useAssistantStackLifecycle } from './assistantStack';
import { CheckCallout, CopyCommand, InstallJobCallout, shownVersion } from './stackLocationCallouts';
import { HAS_MAC_CALENDARS } from './thisHost';
import { useStackLocation } from './useStackLocation';

/** The note under the form: what switching keeps, and what a remote stack can't do yet. */
export const SWITCH_NOTE =
  'Switching doesn’t move chats, memory, agents or add-on data. Each computer keeps its own, and switching back ' +
  `finds this computer’s as you left them. ${remoteStackMissingFeatures(HAS_MAC_CALENDARS)} don’t work with a stack on another ` +
  'computer yet.';

const PHASE_WORDS: Record<AssistantStackLifecyclePhase, string> = {
  idle: 'Not started',
  starting: 'Starting',
  ready: 'Running',
  stopping: 'Stopping',
  stopped: 'Stopped',
  error: 'Didn’t start',
};

/**
 * **Where the agent stack runs** (remote stack plan, phase 5): this computer, or another one
 * reached over SSH. Checking connects without storing anything; **Switch** stores the location
 * and restarts the stack there. Used by Settings › Assistant and by the layer over the start-up
 * screen, so it works with no stack running.
 */
export const StackLocationSection: React.FC<{ initialChoice?: 'local' | 'ssh' }> = ({ initialChoice }) => {
  const model = useStackLocation(initialChoice);
  const lifecycle = useAssistantStackLifecycle();
  const groupName = useId();
  const ids = { host: useId(), port: useId(), user: useId(), key: useId(), folder: useId(), listener: useId() };
  const reachName = useId();
  // The key typed before switching to Address, so switching back finds it again.
  const [heldKey, setHeldKey] = useState('');
  const [pickingKey, setPickingKey] = useState(false);
  const { state, choice, draft, setDraft, check, job, switchState } = model;

  const confirming = switchState.phase === 'confirm';
  useRestartWhenIdle(confirming && switchState.queued, confirming, () => {
    if (switchState.phase === 'confirm') model.doSwitch(switchState.target);
  });

  if (model.loadError) {
    return (
      <SettingsSection id="settings-stack-location" title="Where the agent stack runs">
        <Callout variant="destructive">{model.loadError}</Callout>
      </SettingsSection>
    );
  }
  if (!state || !choice) {
    return <SettingsSection id="settings-stack-location" title="Where the agent stack runs">{null}</SettingsSection>;
  }

  const stored = state.location;
  const storedRemote = stored?.kind === 'ssh' ? stored : null;
  // A stored location that doesn't parse counts as remote: nothing runs here.
  const runsElsewhere = Boolean(storedRemote || state.storedError);
  const lifecycleWord = lifecycle.phase === 'ready' && storedRemote ? 'Connected' : PHASE_WORDS[lifecycle.phase];
  const version = shownVersion(state.version);
  const localStatus = runsElsewhere ? 'Not in use' : `${lifecycleWord} · ${version}`;
  const remoteStatus = storedRemote
    ? `${sshLocationLabel(storedRemote)} · ${lifecycleWord} · ${version}`
    : 'A home server, mini PC or NAS, reached over SSH';
  const switching = switchState.phase === 'switching';
  const busy = switching || job?.phase === 'running';

  const pickKeyFile = () => {
    setPickingKey(true);
    void window.electronAPI.stackLocation
      .pickKeyFile()
      .then((picked) => {
        if (picked) setDraft({ key: { kind: 'file', path: picked } });
      })
      .finally(() => setPickingKey(false));
  };

  const card = (value: 'local' | 'ssh', title: string, description: string) => (
    <ChoiceRow
      variant="card"
      control={
        <Radio
          name={groupName}
          checked={choice === value}
          disabled={state.fixedByEnv || busy}
          onChange={() => {
            model.setChoice(value);
            model.clearCheck();
          }}
        />
      }
      title={title}
      description={description}
    />
  );

  return (
    <SettingsSection id="settings-stack-location" title="Where the agent stack runs">
      <ChoiceGroup kind="radio" aria-label="Where the agent stack runs" className="grid gap-2 sm:grid-cols-2">
        {card('local', 'This computer', localStatus)}
        {card('ssh', 'Another computer', remoteStatus)}
      </ChoiceGroup>
      {state.fixedByEnv ? (
        <p className="wb-settings-hint">
          BOUNDARY_ASSISTANT_ROOT names the stack folder, so the agent stack runs on this computer.
        </p>
      ) : null}
      {state.storedError ? <Callout variant="destructive">{state.storedError}</Callout> : null}

      {!state.fixedByEnv && choice === 'local' && runsElsewhere ? (
        <Callout variant="warn" layout="stacked">
          <p>
            {storedRemote
              ? `Switching disconnects from ${storedRemote.host} and starts the agent stack on this computer. The other computer’s stack keeps running.`
              : 'Switching starts the agent stack on this computer.'}
          </p>
          <div className="wb-callout-actions flex flex-wrap gap-2">
            <Button variant="primary" type="button" disabled={switching} onClick={() => model.requestSwitch({ kind: 'local' })}>
              {switching ? 'Switching…' : 'Switch to this computer'}
            </Button>
            <Button variant="secondary" type="button" disabled={switching} onClick={() => model.setChoice('ssh')}>
              Cancel
            </Button>
          </div>
        </Callout>
      ) : null}

      {!state.fixedByEnv && choice === 'ssh' ? (
        <form
          className="flex flex-col"
          aria-label="Another computer"
          onSubmit={(event) => {
            event.preventDefault();
            model.runCheck();
          }}
        >
          <ChoiceGroup kind="radio" label="Reach it by" className="mb-2 flex flex-col gap-1">
            <ChoiceRow
              control={
                <Radio name={reachName} checked={!draft.via} disabled={busy} onChange={() => {
                    if (draft.via) setHeldKey(draft.via.listenerKey);
                    setDraft({ via: undefined });
                  }} />
              }
              title="Address"
            />
            <ChoiceRow
              control={
                <Radio
                  name={reachName}
                  checked={Boolean(draft.via)}
                  disabled={busy}
                  onChange={() => setDraft({ via: { kind: 'listener', listenerKey: heldKey } })}
                />
              }
              title="Listener key"
            />
          </ChoiceGroup>
          {draft.via ? (
            <>
              <Field
                label="Listener key"
                htmlFor={ids.listener}
                hint={
                  <>
                    On that computer, download ssh-listener.sh from the agent stack’s release and run{' '}
                    <code className="font-mono">{STACK_LISTENER_SETUP_COMMAND}</code>. It prints the key.
                  </>
                }
              >
                <Input
                  id={ids.listener}
                  className="font-mono"
                  value={draft.via.listenerKey}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(event) => setDraft({ via: { kind: 'listener', listenerKey: event.target.value } })}
                />
              </Field>
              <div className="mb-2 flex flex-col gap-1">
                <span className="text-fg-muted">This computer</span>
                {model.linkKey?.success ? (
                  <>
                    <p>Run this on that computer to let this computer in:</p>
                    <CopyCommand command={model.linkKey.allowCommand} />
                  </>
                ) : model.linkKey && 'error' in model.linkKey ? (
                  <Callout variant="warn" layout="stacked">
                    <p>{model.linkKey.error}</p>
                    <div className="wb-callout-actions flex flex-wrap gap-2">
                      <Button variant="secondary" type="button" onClick={model.retryLinkKey}>
                        Try again
                      </Button>
                    </div>
                  </Callout>
                ) : null}
              </div>
            </>
          ) : (
            <div className="grid grid-cols-[2fr_1fr] gap-x-2.5">
              <Field label="Host" htmlFor={ids.host}>
                <Input
                  id={ids.host}
                  className="font-mono"
                  value={draft.host}
                  placeholder="homeserver.local"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(event) => setDraft({ host: event.target.value })}
                />
              </Field>
              <Field label="Port" htmlFor={ids.port}>
                <Input
                  id={ids.port}
                  className="font-mono"
                  inputMode="numeric"
                  value={String(draft.port)}
                  disabled={busy}
                  onChange={(event) => setDraft({ port: Number(event.target.value.replace(/\D/g, '')) || 0 })}
                />
              </Field>
            </div>
          )}
          <div className="grid grid-cols-[2fr_1fr] gap-x-2.5">
            <Field label="User" htmlFor={ids.user}>
              <Input
                id={ids.user}
                className="font-mono"
                value={draft.user}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                onChange={(event) => setDraft({ user: event.target.value })}
              />
            </Field>
            <Field
              label="Sign in with"
              htmlFor={ids.key}
              hint={
                draft.key.kind === 'file' ? (
                  <>
                    <span className="break-all font-mono">{draft.key.path}</span>{' '}
                    <Button variant="link" disabled={busy || pickingKey} onClick={pickKeyFile}>
                      Choose another key…
                    </Button>
                  </>
                ) : (
                  'Or a key file without a passphrase'
                )
              }
            >
              <NativeSelect
                id={ids.key}
                value={draft.key.kind}
                disabled={busy || pickingKey}
                onChange={(event) => {
                  if (event.target.value === 'agent') setDraft({ key: { kind: 'agent' } });
                  else pickKeyFile();
                }}
              >
                <option value="agent">SSH agent</option>
                <option value="file">Key file…</option>
              </NativeSelect>
            </Field>
          </div>
          <Field label="Stack folder on that computer" htmlFor={ids.folder}>
            <Input
              id={ids.folder}
              className="font-mono"
              value={draft.stackFolder}
              placeholder={`/home/${draft.user.trim() || 'you'}/agent-stack`}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              onChange={(event) => setDraft({ stackFolder: event.target.value })}
            />
          </Field>
          <p className="wb-settings-hint">{SWITCH_NOTE}</p>
          <div className="mt-2 flex justify-end">
            <Button variant="primary" type="submit" disabled={busy || model.checking}>
              {model.checking ? 'Checking…' : 'Check connection'}
            </Button>
          </div>
        </form>
      ) : null}

      {job ? (
        <InstallJobCallout
          job={job}
          onStop={model.stopInstall}
          onCheck={() => model.runCheck()}
          onGiveUp={model.giveUpInstall}
          onRetry={model.retryInstall}
        />
      ) : null}
      {model.jobError ? <Callout variant="destructive">{model.jobError}</Callout> : null}
      {choice === 'ssh' && check ? (
        <CheckCallout
          check={check}
          fromRemoteLabel={storedRemote ? storedRemote.host : null}
          allowCommand={model.linkKey?.success ? model.linkKey.allowCommand : undefined}
          switching={switching}
          onCheck={() => model.runCheck()}
          onConfirmKey={model.confirmKey}
          onCancel={model.clearCheck}
          onInstall={(kind, leaveOutModels) => {
            if ('location' in check) model.startInstall(check.location, kind, leaveOutModels);
          }}
          onSwitch={() => {
            if (check.kind === 'ready') model.requestSwitch(check.location);
          }}
        />
      ) : null}

      {switchState.phase === 'confirm' ? (
        <Callout variant="warn" layout="stacked">
          <RunningNotice work={switchState.work} />
          <div className="wb-callout-actions flex flex-wrap gap-2">
            <Button
              variant="secondary"
              type="button"
              disabled={switchState.queued}
              onClick={() => model.setSwitchState({ ...switchState, queued: true })}
            >
              {switchState.queued ? 'Switches when the task finishes' : 'Switch when it finishes'}
            </Button>
            <Button variant="secondary" type="button" onClick={() => model.doSwitch(switchState.target)}>
              Switch now
            </Button>
            <Button variant="secondary" type="button" onClick={() => model.setSwitchState({ phase: 'idle' })}>
              Cancel
            </Button>
          </div>
        </Callout>
      ) : null}
      {model.switchError ? <Callout variant="destructive">{model.switchError}</Callout> : null}
    </SettingsSection>
  );
};
