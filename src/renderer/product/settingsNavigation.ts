import { createAppEvent } from '../lib/appEvent';

/** What `openSettings` can open: the Settings page (`general`) or one of its panels. */
export type SettingsTab =
  | 'general'
  | 'assistant'
  | 'reply-text'
  | 'writing-voices'
  | 'passwords'
  | 'calendars'
  | 'coding'
  | 'browser'
  | 'access'
  | 'updates';

/** The panels, each of which opens in a sheet over the current screen. */
export type SettingsPanelTab = Exclude<SettingsTab, 'general'>;

/**
 * The page and every panel. `titled` panels open with their own heading, which
 * holds their InfoTip, so the sheet leaves its heading out. What each panel renders is in
 * settingsPanels.tsx, kept apart so this module stays free of panel imports.
 */
const SETTINGS_TAB_INFO: Record<SettingsTab, { label: string; titled?: boolean }> = {
  general: { label: 'Settings' },
  assistant: { label: 'Assistant' },
  'reply-text': { label: 'Reply text' },
  'writing-voices': { label: 'Writing voices' },
  passwords: { label: 'Passwords & Logins' },
  calendars: { label: 'Calendars' },
  coding: { label: 'Coding folders', titled: true },
  browser: { label: 'Agent browser', titled: true },
  access: { label: 'Computer access' },
  updates: { label: 'Updates' },
};

export function settingsTabInfo(tab: SettingsTab): { label: string; titled: boolean } {
  const info = SETTINGS_TAB_INFO[tab];
  return { label: info.label, titled: info.titled ?? false };
}

/** A panel. Anything else, including an unknown id, means the Settings page. */
export function isSettingsPanelTab(tab: unknown): tab is SettingsPanelTab {
  return typeof tab === 'string' && tab !== 'general' && Object.hasOwn(SETTINGS_TAB_INFO, tab);
}

/** A panel an experiment adds, by its id. */
export type ExperimentPanelTab = `experiment:${string}`;

export interface OpenSettingsRequest {
  /** The page, one of its panels, or `experiment:<id>` for a panel an experiment adds. */
  tab: SettingsTab | ExperimentPanelTab;
  /** Go to this screen first and open the panel over it, for a setting that lives there. */
  over?: 'services';
  /** Passwords & Logins: the agent whose logins to show. */
  agentSlug?: string;
  /** Calendars: start on the connect sheet; closing it without connecting closes the panel too. */
  connectFromChat?: boolean;
  /** Writing voices: open on the create sheet (an agent sheet's New voice…). */
  newWritingVoice?: boolean;
}

const openSettingsEvent = createAppEvent<OpenSettingsRequest>('boundary:open-settings');

/** Ask the ready shell to show a Settings panel, e.g. from a chat's "saved login" note. */
export const openSettings = openSettingsEvent.send;

export const useOpenSettingsRequests = openSettingsEvent.useListener;
