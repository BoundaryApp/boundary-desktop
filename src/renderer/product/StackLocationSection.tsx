import React, { useId, useState } from 'react';
import type { AssistantStackLifecyclePhase } from '../../shared/types/assistantStack';
import { sshLocationLabel } from '../../shared/types/stackHostLocation';
import { remoteStackMissingFeatures } from '../../shared/types/stackLocation';
import { SettingsSection } from '@boundaryapp/ui/settings-section';
import { Callout } from '@boundaryapp/ui/alert';
import { Button } from '@boundaryapp/ui/button';
import { ChoiceGroup } from '@boundaryapp/ui/choice-group';
import { ChoiceRow } from '@boundaryapp/ui/choice-row';
import { Radio } from '@boundaryapp/ui/radio';
import { RunningNotice, useRestartWhenIdle } from './assistantRestart';
import { useAssistantStackLifecycle } from './assistantStack';
import { SshLocationForm } from './SshLocationForm';
import { CheckCallout, InstallJobCallout, shownVersion } from './stackLocationCallouts';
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
  // Held here rather than in the form, so they outlast picking This computer: the listener key
  // typed before switching to Address, and whether the key file dialog is open.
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
        <SshLocationForm
          draft={draft}
          setDraft={setDraft}
          heldKey={heldKey}
          setHeldKey={setHeldKey}
          pickingKey={pickingKey}
          onPickKeyFile={pickKeyFile}
          linkKey={model.linkKey}
          onRetryLinkKey={model.retryLinkKey}
          busy={busy}
          checking={model.checking}
          onCheck={() => model.runCheck()}
          note={SWITCH_NOTE}
        />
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
              onClick={model.queueSwitch}
            >
              {switchState.queued ? 'Switches when the task finishes' : 'Switch when it finishes'}
            </Button>
            <Button variant="secondary" type="button" onClick={() => model.doSwitch(switchState.target)}>
              Switch now
            </Button>
            <Button variant="secondary" type="button" onClick={model.cancelSwitch}>
              Cancel
            </Button>
          </div>
        </Callout>
      ) : null}
      {model.switchError ? <Callout variant="destructive">{model.switchError}</Callout> : null}
    </SettingsSection>
  );
};
