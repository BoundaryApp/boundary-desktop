import React from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { Segmented } from '@boundaryapp/ui/segmented';
import { useThemePreference } from '../theme';
import { useReplyText } from '../replyText';
import { describeReplyText } from '../../shared/replyText';
import { SettingsRow, SettingsSection } from '@boundaryapp/ui/settings-section';
import { useBusySendPref } from './chat/busySendPref';
import { experimentSettingsTabs, rendererExperiments } from '../experiments';
import { dispatchAppCommand, isMacPlatform } from './useAppShortcuts';
import { CirclesProfileSection, NotificationsSettingsSection } from './circles';
import { useDesktopAgentSwitch } from './desktopAgent/useDesktopAgentSwitch';
import { PanelShortcutField } from './desktopAgent/PanelShortcutField';
import { APP_NAME } from '../../shared/buildIdentity';
import { Button } from '@boundaryapp/ui/button';
import { Switch } from '@boundaryapp/ui/switch';
import { openSettings } from './settingsNavigation';
import { SettingsLinkRow, SettingsPanelRow } from './SettingsPanelRow';
import { StopAgentRows, useAgentAccess } from './agentAccess';
import { useBuiltinAgentName } from './useBuiltinAgentName';
import { useStackCapability } from './stackCapabilities';
import {
  useAccessSummary,
  useAssistantSummary,
  useBrowserSummary,
  useCodingSummary,
  useLoginsSummary,
  useUpdatesSummary,
  useVoicesSummary,
} from './settingsSummaries';
import { formatModKey, formatShortcut } from '../../shared/appCommands';

/** What agents can reach, a row per panel, then Stop agent, which cuts all of it off. */
const AgentReachSection: React.FC<{ panelOpen: boolean }> = ({ panelOpen }) => {
  const agentName = useBuiltinAgentName();
  const access = useAgentAccess();
  const hostCallbacks = useStackCapability('hostCallbacks');
  const accessSummary = useAccessSummary(access, panelOpen);
  const loginsSummary = useLoginsSummary(panelOpen);
  const browserSummary = useBrowserSummary(panelOpen);
  const codingSummary = useCodingSummary();
  return (
    <SettingsSection id="settings-reach" title="What your agents can reach">
      <SettingsPanelRow tab="access" summary={accessSummary} />
      <SettingsPanelRow tab="passwords" summary={loginsSummary} />
      <SettingsPanelRow tab="browser" summary={browserSummary} />
      <SettingsPanelRow tab="coding" summary={codingSummary} />
      {hostCallbacks ? <StopAgentRows agentName={agentName} access={access} /> : null}
    </SettingsSection>
  );
};

/** The app itself: where its assistant runs, its updates and the panels experiments add. */
const AppSection: React.FC<{ panelOpen: boolean }> = ({ panelOpen }) => {
  const assistantSummary = useAssistantSummary(panelOpen);
  const updatesSummary = useUpdatesSummary();
  return (
    <SettingsSection id="settings-app" title={APP_NAME}>
      <SettingsPanelRow tab="assistant" summary={assistantSummary} />
      <SettingsPanelRow tab="updates" summary={updatesSummary} />
      {experimentSettingsTabs().map(({ id, label }) => (
        <SettingsLinkRow key={id} label={label} onOpen={() => openSettings({ tab: `experiment:${id}` })} />
      ))}
    </SettingsSection>
  );
};

/** Everything on the Settings page under its search: short settings in place, a row for each panel. */
export const SettingsSections: React.FC<{
  /** A panel is open over the page; the rows read their state again when it closes. */
  panelOpen: boolean;
}> = ({ panelOpen }) => {
  const voicesSummary = useVoicesSummary(panelOpen);
  const [themePreference, setThemePreference] = useThemePreference();
  const [replyText] = useReplyText();
  const [busySend, setBusySend] = useBusySendPref();
  const desktopAgent = useDesktopAgentSwitch();

  return (
    <>
      <SettingsSection id="settings-appearance" title="Appearance">
        <SettingsRow label="Theme">
          <Segmented
            aria-label="Theme"
            value={themePreference}
            onChange={setThemePreference}
            options={[
              { value: 'system', label: 'System', icon: <Monitor aria-hidden="true" /> },
              { value: 'light', label: 'Light', icon: <Sun aria-hidden="true" /> },
              { value: 'dark', label: 'Dark', icon: <Moon aria-hidden="true" /> },
            ]}
          />
        </SettingsRow>
        <SettingsPanelRow tab="reply-text" summary={describeReplyText(replyText)} />
      </SettingsSection>

      <SettingsSection id="settings-chat" title="Chat">
        <SettingsRow
          label="When you send while an agent is replying"
          hint={
            busySend === 'queue'
              ? `Enter queues your message until the reply finishes. ${formatModKey('↵', isMacPlatform())} stops the reply and sends now.`
              : 'Enter asks whether to send now, queue it or keep editing.'
          }
        >
          <Segmented
            aria-label="When you send while an agent is replying"
            value={busySend}
            onChange={setBusySend}
            options={[
              { value: 'ask', label: 'Ask each time' },
              { value: 'queue', label: 'Always queue' },
            ]}
          />
        </SettingsRow>
        {desktopAgent.available ? (
          <SettingsRow
            label="Keep the agent button on the desktop"
            hint="The agent's button floats over every app, and closing this window hides it instead of closing it."
          >
            <Switch
              checked={desktopAgent.on}
              label="Keep the agent button on the desktop"
              onChange={(next) => void window.electronAPI.desktopAgent.set(next)}
            />
          </SettingsRow>
        ) : null}
        {desktopAgent.available && desktopAgent.on ? (
          <SettingsRow label="Show the agent button" hint="Hide button in the button's menu hides it until this is on again.">
            <Switch
              checked={!desktopAgent.hidden}
              label="Show the agent button"
              onChange={(show) => void window.electronAPI.desktopAgent.setHidden(!show)}
            />
          </SettingsRow>
        ) : null}
        {desktopAgent.available && desktopAgent.on ? (
          <SettingsRow
            label="Shortcut from any app"
            hint={`Opens and closes the agent's panel while you work in another app. ${formatShortcut('toggle-agent', isMacPlatform())} works only inside ${APP_NAME}.`}
          >
            <PanelShortcutField shortcut={desktopAgent.shortcut} />
          </SettingsRow>
        ) : null}
        <SettingsPanelRow tab="writing-voices" summary={voicesSummary} />
      </SettingsSection>

      <AgentReachSection panelOpen={panelOpen} />

      <NotificationsSettingsSection />

      {rendererExperiments.map(({ SettingsSection }, index) =>
        SettingsSection ? <SettingsSection key={index} /> : null
      )}

      <SettingsSection id="settings-models" title="Models">
        <SettingsRow label="Connections, order and fallbacks" hint="In Inference, with what your Circles share.">
          <Button variant="secondary" type="button" onClick={() => dispatchAppCommand('go-inference')}>
            Open Inference
          </Button>
        </SettingsRow>
      </SettingsSection>

      <CirclesProfileSection />

      <AppSection panelOpen={panelOpen} />
    </>
  );
};
