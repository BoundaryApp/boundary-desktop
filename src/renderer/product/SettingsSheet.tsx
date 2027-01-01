import React from 'react';
import { Sheet } from '@boundaryapp/ui/sheet';
import { experimentSettingsTabs, type ExperimentSettingsTab } from '../experiments';
import { useInferenceStatus } from '../onboarding/inferenceStatus';
import { appCloudProvider } from './cloudInferenceCopy';
import { SETTINGS_PANELS } from './settingsPanels';
import {
  isSettingsPanelTab,
  settingsTabInfo,
  type ExperimentPanelTab,
  type OpenSettingsRequest,
  type SettingsPanelTab,
} from './settingsNavigation';

/** A request for a panel, the app's or an experiment's. */
export type SheetRequest = OpenSettingsRequest & { tab: SettingsPanelTab | ExperimentPanelTab };

const experimentPanel = (tab: string): ExperimentSettingsTab | undefined =>
  experimentSettingsTabs().find(({ id }) => tab === `experiment:${id}`);

/** Whether the request names a panel. Anything else means the Settings page. */
export function opensPanel(request: OpenSettingsRequest): request is SheetRequest {
  return isSettingsPanelTab(request.tab) || experimentPanel(request.tab) !== undefined;
}

interface SettingsSheetProps {
  request: SheetRequest;
  onClose: () => void;
}

/** A Settings panel over the current screen, which stays mounted behind it. */
export const SettingsSheet: React.FC<SettingsSheetProps> = ({ request, onClose }) => {
  const { tab } = request;
  const { status } = useInferenceStatus();
  const added = experimentPanel(tab);
  // An experiment's panel opens with its own heading.
  const { label, titled } = isSettingsPanelTab(tab) ? settingsTabInfo(tab) : { label: added?.label ?? '', titled: true };

  return (
    <Sheet
      open
      variant="side"
      onClose={onClose}
      label={label}
      title={titled ? undefined : label}
      className="wb-reading"
    >
      {isSettingsPanelTab(tab) ? (
        SETTINGS_PANELS[tab]({ request, cloudProvider: appCloudProvider(status), onClose })
      ) : added ? (
        <added.Panel />
      ) : null}
    </Sheet>
  );
};
