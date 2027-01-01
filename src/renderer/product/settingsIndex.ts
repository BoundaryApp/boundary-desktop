import { APP_NAME } from '../../shared/buildIdentity';
import type { ExperimentSettingsTab } from '../experiments';
import { keywordMatches, norm } from './addons/storeSearch';
import type { InferenceTab } from './inference/inferenceNavigation';
import { settingsTabInfo, type OpenSettingsRequest, type SettingsPanelTab } from './settingsNavigation';
import { THIS_HOST } from './thisHost';

// What Settings search finds (settings spec, Phase 4): every setting on the page, in its panels,
// and the ones that live on another screen.

/** The headings on the page that a result scrolls to, by element id. */
export type SettingsSectionId =
  | 'settings-appearance'
  | 'settings-chat'
  | 'settings-reach'
  | 'settings-notifications'
  | 'settings-circles';

export type SettingsTarget =
  | { kind: 'section'; id: SettingsSectionId }
  | { kind: 'panel'; request: OpenSettingsRequest }
  | { kind: 'inference'; tab: InferenceTab }
  /** Set from a chat or a project, so it opens Chat; the entry's place says where to look. */
  | { kind: 'chat' };

export interface SettingsEntry {
  name: string;
  /** Where the setting lives, shown beside its name. */
  place: string;
  keywords: string[];
  go: SettingsTarget;
}

/** What decides which settings this computer has. */
export interface SettingsIndexContext {
  /** The platform has the desktop agent button. */
  desktopButton: boolean;
  /** The button is on, which shows its other two settings. */
  desktopButtonOn: boolean;
  /** The stack can reach this computer: Stop agent, grants, tokens and the agent browser need it. */
  hostCallbacks: boolean;
  /** Levels for commands on this computer are switched on. */
  hostAccess: boolean;
  /** The level isn't Off, so changes made by commands are listed with Undo. */
  hostChanges: boolean;
  /** This build can send crash reports. */
  crashReports: boolean;
  inCircle: boolean;
  experimentTabs: Pick<ExperimentSettingsTab, 'id' | 'label'>[];
}

const section = (name: string, place: string, id: SettingsSectionId, keywords: string[]): SettingsEntry => ({
  name,
  place,
  keywords,
  go: { kind: 'section', id },
});

/** A setting inside a panel, placed by the panel's name. */
const inPanel = (name: string, tab: SettingsPanelTab, keywords: string[]): SettingsEntry => ({
  name,
  place: settingsTabInfo(tab).label,
  keywords,
  go: { kind: 'panel', request: { tab } },
});

/** A panel itself, which has a row on the page. */
const panel = (tab: SettingsPanelTab, keywords: string[]): SettingsEntry => ({
  ...inPanel(settingsTabInfo(tab).label, tab, keywords),
  place: 'Settings',
});

const inference = (name: string, tab: InferenceTab, place: string, keywords: string[]): SettingsEntry => ({
  name,
  place: `Inference › ${place}`,
  keywords,
  go: { kind: 'inference', tab },
});

export function settingsIndex(ctx: SettingsIndexContext): SettingsEntry[] {
  // Inference has no Sharing tab without a Circle; the Local card on Connections says how to start.
  const sharing = (name: string, keywords: string[]): SettingsEntry =>
    ctx.inCircle ? inference(name, 'sharing', 'Sharing', keywords) : inference(name, 'connections', 'Connections', keywords);
  return [
    section('Theme', 'Appearance', 'settings-appearance', ['appearance', 'light', 'dark', 'system', 'colors']),
    panel('reply-text', ['font', 'typeface', 'serif', 'text size', 'line height', 'appearance', 'reading']),
    section('When you send while an agent is replying', 'Chat', 'settings-chat', ['queue', 'interrupt', 'enter', 'busy']),
    ...(ctx.desktopButton
      ? [section('Keep the agent button on the desktop', 'Chat', 'settings-chat', ['floating', 'desktop agent'])]
      : []),
    ...(ctx.desktopButton && ctx.desktopButtonOn
      ? [
          section('Show the agent button', 'Chat', 'settings-chat', ['hidden', 'desktop agent']),
          section('Shortcut from any app', 'Chat', 'settings-chat', ['keyboard', 'hotkey', 'keys']),
        ]
      : []),
    panel('writing-voices', ['tone', 'style', 'samples', 'write like me']),
    panel('access', ['permissions', 'files', 'clipboard', 'host access']),
    ...(ctx.hostAccess
      ? [
          inPanel(`Commands on ${THIS_HOST}`, 'access', ['off', 'standard', 'full access', 'level', 'terminal', 'shell']),
          ...(ctx.hostChanges ? [inPanel('Recent changes', 'access', ['undo', 'changed files', 'history'])] : []),
        ]
      : []),
    ...(ctx.hostCallbacks
      ? [
          inPanel('Always-allowed grants', 'access', ['revoke', 'permissions', 'approvals', 'allow', 'grants']),
          inPanel('Replace tokens', 'access', ['rotate', 'token', 'security']),
          section('Stop agent', 'What your agents can reach', 'settings-reach', ['stop agents', 'emergency', 'kill switch', 'turn access back on']),
          inPanel('Integration keys', 'access', ['api key', 'access key', 'client']),
        ]
      : []),
    panel('passwords', ['logins', 'credentials', 'vault', 'sign in', 'saved login']),
    panel('browser', ['chrome', 'browser', `${APP_NAME}’s browser`.toLowerCase(), `${APP_NAME}'s browser`.toLowerCase()]),
    ...(ctx.hostCallbacks
      ? [
          inPanel('Blocked and allowed sites', 'browser', ['sites', 'websites', 'block', 'allow']),
          inPanel('Web search', 'browser', ['searxng', 'internet', 'google']),
        ]
      : []),
    panel('coding', ['coding agent', 'folders', 'opencode', 'projects', 'repository', 'code']),
    section('Notifications', 'Settings', 'settings-notifications', ['circle notifications', 'alerts', 'message text']),
    {
      name: settingsTabInfo('calendars').label,
      place: 'Services',
      keywords: ['caldav', 'icloud', 'google', 'events', 'connect a calendar'],
      go: { kind: 'panel', request: { tab: 'calendars', over: 'services' } },
    },
    inference('Connect and test Local', 'connections', 'Connections', ['local', 'ollama', 'lm studio', 'model server', 'models', 'test']),
    inference('Connect and test OpenRouter', 'connections', 'Connections', ['openrouter', 'api key', 'cloud', 'models', 'test']),
    inference('Default model and fallbacks', 'stack', 'Stack', ['app default', 'fallbacks', 'model order', 'stack', 'models']),
    {
      name: 'Model for one chat',
      place: 'The model chip under the message box',
      keywords: ['chat override', 'override', 'switch model', 'models'],
      go: { kind: 'chat' },
    },
    {
      name: 'Model for a project',
      place: 'Inference, at the foot of a project’s left panel',
      keywords: ['project pin', 'pin', 'models'],
      go: { kind: 'chat' },
    },
    {
      name: 'Privacy lock',
      place: 'Inference, at the foot of a project’s left panel',
      keywords: ['private project', 'lock', 'private'],
      go: { kind: 'chat' },
    },
    sharing('Share my model', ['sharing', 'share', 'away mode', 'pause sharing', 'models']),
    sharing('Trusted and private people', ['trusted', 'trust', 'private', 'per person', 'members']),
    section('Circles profile', 'Circles', 'settings-circles', ['your name', 'display name', 'diagnostics']),
    panel('assistant', ['stack', 'agent stack', 'hermes']),
    inPanel('Where the agent stack runs', 'assistant', ['location', 'another computer', 'ssh', 'server', 'remote']),
    inPanel('Restart the assistant', 'assistant', ['reboot', 'reload']),
    inPanel('Chat history', 'assistant', ['export', 'import', 'backup']),
    panel('updates', ['version', 'upgrade', 'check for updates', 'update key', 'add-ons']),
    inPanel('Release channel', 'updates', ['beta', 'stable', 'prerelease']),
    ...(ctx.crashReports ? [inPanel('Crash reports', 'updates', ['diagnostics', 'errors', 'telemetry', 'sentry'])] : []),
    ...ctx.experimentTabs.map(
      ({ id, label }): SettingsEntry => ({
        name: label,
        place: 'Settings',
        keywords: [],
        go: { kind: 'panel', request: { tab: `experiment:${id}` } },
      })
    ),
  ];
}

/** How well a setting answers the query, as the add-on store's search scores: 0 for no match, higher first. */
function score({ name, place, keywords }: SettingsEntry, q: string): number {
  const text = norm(name);
  if (text.startsWith(q)) return 4;
  if (text.includes(q)) return 3;
  if (keywords.some((keyword) => keywordMatches(keyword, q))) return 2;
  return norm(place).includes(q) ? 1 : 0;
}

/** Matching settings, best first; ties keep the page's order. */
export function searchSettings(entries: SettingsEntry[], query: string): SettingsEntry[] {
  const q = norm(query);
  if (!q) return [];
  return entries
    .map((entry, index) => ({ entry, index, score: score(entry, q) }))
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((match) => match.entry);
}
