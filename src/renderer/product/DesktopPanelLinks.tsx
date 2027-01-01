import { useEffect, useRef } from 'react';
import { desktopAgentDocuments, leavePanelForWindow } from './desktopAgent/desktopPanel';
import { useOpenSettingsRequests } from './settingsNavigation';
import { useOpenInferenceRequests } from './inference/inferenceNavigation';
import { useAddonPageRequest } from './addons/addonNavigation';

const leaveIfPanelAsked = (): void => {
  if (desktopAgentDocuments().panel?.hasFocus()) leavePanelForWindow();
};

/**
 * Settings, Inference and an add-on's page open in Boundary's window, which
 * can be hidden or covered. Asked for from the desktop panel, they bring it forward (ADR 0058 §14).
 */
export function DesktopPanelLinks(): null {
  useOpenSettingsRequests(leaveIfPanelAsked);
  useOpenInferenceRequests(leaveIfPanelAsked);
  const { seq } = useAddonPageRequest();
  const seen = useRef(seq);
  useEffect(() => {
    if (seq === seen.current) return;
    seen.current = seq;
    leaveIfPanelAsked();
  }, [seq]);
  return null;
}
