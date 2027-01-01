import React from 'react';
import { ChevronRight } from 'lucide-react';
import { openSettings, settingsTabInfo, type OpenSettingsRequest, type SettingsPanelTab } from './settingsNavigation';
import './settings.css';

/** A Settings row that opens one thing: its name, a short value on the right and a chevron. */
export const SettingsLinkRow: React.FC<{
  label: string;
  value?: string | null;
  anchor?: string;
  onOpen: () => void;
}> = ({ label, value, anchor, onOpen }) => (
  <button type="button" className="wb-settings-row wb-settings-link" data-guide-anchor={anchor} onClick={onOpen}>
    <span className="wb-settings-label">{label}</span>
    {value ? <span className="wb-settings-link-value">{value}</span> : null}
    <ChevronRight size={14} aria-hidden="true" />
  </button>
);

/** The row for one panel, which opens in a sheet over Settings. */
export const SettingsPanelRow: React.FC<{ tab: SettingsPanelTab; summary: string | null }> = ({ tab, summary }) => (
  <SettingsLinkRow
    label={settingsTabInfo(tab).label}
    value={summary}
    anchor={`settings-${tab}`}
    onOpen={() => openSettings({ tab } satisfies OpenSettingsRequest)}
  />
);
