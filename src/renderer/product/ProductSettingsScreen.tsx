import React, { useState } from 'react';
import { useInferenceStatus } from '../onboarding/inferenceStatus';
import { appCloudProvider } from './cloudInferenceCopy';
import { SETTINGS_PANELS } from './settingsPanels';
import { SETTINGS_TABS, isSettingsPanelTab, type OpenSettingsRequest } from './settingsNavigation';
import { experimentSettingsTabs } from '../experiments';
import { GeneralSettings } from './GeneralSettings';
import { Button } from '../components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';

interface ProductSettingsScreenProps {
  onBack: () => void;
  /**
   * What asked for Settings: its tab opens instead of General (e.g. from a chat's saved-login
   * note), and that tab's panel gets the whole request (agent, connect or create sheet).
   */
  request?: OpenSettingsRequest;
}

/** The tab value of a tab an experiment adds. */
function experimentTabValue(id: string): string {
  return `experiment:${id}`;
}

export const ProductSettingsScreen: React.FC<ProductSettingsScreenProps> = ({
  onBack,
  request,
}) => {
  const experimentTabs = experimentSettingsTabs();
  // An app tab, or experimentTabValue(id) for a tab an experiment adds.
  const [tab, setTab] = useState<string>(
    isSettingsPanelTab(request?.tab) || experimentTabs.some((t) => experimentTabValue(t.id) === request?.tab) ? request.tab : 'general',
  );
  const { status } = useInferenceStatus();

  return (
    <section className="wb-inference wb-reading" aria-label="Settings">
      <Button variant="secondary" type="button" onClick={onBack}>
        Back to chat
      </Button>
      <h1>Settings</h1>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label="Settings sections" className="mt-4 mb-2">
          {SETTINGS_TABS.map((t) => (
            <TabsTrigger key={t.id} value={t.id} data-guide-anchor={`settings-${t.id}`}>
              {t.label}
            </TabsTrigger>
          ))}
          {experimentTabs.map((t) => (
            <TabsTrigger key={t.id} value={experimentTabValue(t.id)}>
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>

        {experimentTabs.map(({ id, Panel }) => (
          <TabsContent key={id} value={experimentTabValue(id)}>
            {tab === experimentTabValue(id) ? <Panel /> : null}
          </TabsContent>
        ))}

        {SETTINGS_TABS.map((t) => (
          <TabsContent key={t.id} value={t.id}>
            {t.id !== tab ? null : isSettingsPanelTab(tab) ? (
              SETTINGS_PANELS[tab]({
                // The request's extras belong to the tab it asked for, not one picked afterwards.
                request: request?.tab === tab ? request : { tab },
                cloudProvider: appCloudProvider(status),
              })
            ) : (
              <GeneralSettings onOpenTab={setTab} />
            )}
          </TabsContent>
        ))}
      </Tabs>
    </section>
  );
};
