import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Input } from '@boundaryapp/ui/input';
import { experimentSettingsTabs } from '../experiments';
import { useCirclesState } from './circles';
import { useDesktopAgentSwitch } from './desktopAgent/useDesktopAgentSwitch';
import { openInference } from './inference/inferenceNavigation';
import { searchSettings, settingsIndex, type SettingsEntry } from './settingsIndex';
import { openSettings } from './settingsNavigation';
import { SettingsLinkRow } from './SettingsPanelRow';
import { useStackCapability } from './stackCapabilities';
import { dispatchAppCommand } from './useAppShortcuts';
import { useHostAccess } from './useHostAccess';

/** The settings this computer has, as its state allows now. */
function useSettingsIndex(): SettingsEntry[] {
  const { available: desktopButton, on: desktopButtonOn } = useDesktopAgentSwitch();
  const hostCallbacks = useStackCapability('hostCallbacks');
  const [access] = useHostAccess();
  const hostAccess = access?.available === true;
  const hostChanges = hostAccess && access?.level !== 'off';
  const [crashReports, setCrashReports] = useState(false);
  useEffect(() => {
    void window.electronAPI.crashReports.get().then(
      (view) => setCrashReports(view?.available === true),
      (): void => undefined
    );
  }, []);
  const circles = useCirclesState();
  const inCircle = circles.status === 'running' && circles.snapshot.circles.length > 0;
  return useMemo(
    () =>
      settingsIndex({
        desktopButton,
        desktopButtonOn,
        hostCallbacks,
        hostAccess,
        hostChanges,
        crashReports,
        inCircle,
        experimentTabs: experimentSettingsTabs(),
      }),
    [desktopButton, desktopButtonOn, hostCallbacks, hostAccess, hostChanges, crashReports, inCircle]
  );
}

/** The search over every setting. While it has text, its results stand in for the page, which stays mounted. */
export const SettingsSearch: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [query, setQuery] = useState('');
  const entries = useSettingsIndex();
  const searching = query.trim() !== '';
  const results = searchSettings(entries, query);
  // The section a result asked for, shown once the page is back.
  const target = useRef<string | null>(null);

  useEffect(() => {
    const id = target.current;
    if (searching || !id) return;
    target.current = null;
    const heading = document.getElementById(id);
    if (!heading) return;
    heading.tabIndex = -1;
    heading.scrollIntoView?.({ block: 'start' });
    heading.focus({ preventScroll: true });
  }, [searching]);

  const open = ({ go }: SettingsEntry) => {
    if (go.kind === 'panel') openSettings(go.request);
    else if (go.kind === 'inference') openInference({ tab: go.tab });
    else if (go.kind === 'chat') dispatchAppCommand('go-chat');
    else {
      target.current = go.id;
      setQuery('');
    }
  };

  return (
    <>
      <Input
        type="search"
        className="wb-settings-search"
        placeholder="Search settings"
        aria-label="Search settings"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && results[0]) open(results[0]);
        }}
      />
      {searching && results.length ? (
        <ul className="wb-settings-results" aria-label="Settings found">
          {results.map((entry) => (
            <li key={`${entry.name} ${entry.place}`}>
              <SettingsLinkRow label={entry.name} value={entry.place} onOpen={() => open(entry)} />
            </li>
          ))}
        </ul>
      ) : null}
      {searching && !results.length ? (
        <p className="wb-settings-hint wb-settings-none" role="status">
          No settings match “{query.trim()}”.
        </p>
      ) : null}
      <div className="wb-settings-page" hidden={searching}>{children}</div>
    </>
  );
};
