import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppCommand } from '../../../shared/appCommands';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { useOpenInferenceRequests, type OpenInferenceRequest } from '../inference/inferenceNavigation';
import { ProductSettingsScreen } from '../ProductSettingsScreen';
import { searchSettings, settingsIndex, type SettingsIndexContext } from '../settingsIndex';
import { SETTINGS_PANELS } from '../settingsPanels';
import { useOpenSettingsRequests, type OpenSettingsRequest } from '../settingsNavigation';
import { useAppCommand } from '../useAppShortcuts';

const everything: SettingsIndexContext = {
  desktopButton: true,
  desktopButtonOn: true,
  hostCallbacks: true,
  hostAccess: true,
  hostChanges: true,
  crashReports: true,
  inCircle: true,
  experimentTabs: [{ id: 'flags', label: 'Flags' }],
};
const find = (query: string, over: Partial<SettingsIndexContext> = {}) =>
  searchSettings(settingsIndex({ ...everything, ...over }), query);

describe('settings search', () => {
  // The settings spec's "Where each setting goes" table, by the names it uses.
  it.each([
    ['Connect and test Local', { kind: 'inference', tab: 'connections' }],
    ['OpenRouter', { kind: 'inference', tab: 'connections' }],
    ['App default', { kind: 'inference', tab: 'stack' }],
    ['Fallbacks', { kind: 'inference', tab: 'stack' }],
    ['Chat override', { kind: 'chat' }],
    ['Project pin', { kind: 'chat' }],
    ['Privacy lock', { kind: 'chat' }],
    ['Share my model', { kind: 'inference', tab: 'sharing' }],
    ['Trusted', { kind: 'inference', tab: 'sharing' }],
    ['Calendars', { kind: 'panel', request: { tab: 'calendars', over: 'services' } }],
    ['Logins', { kind: 'panel', request: { tab: 'passwords' } }],
    ['Always-allowed grants', { kind: 'panel', request: { tab: 'access' } }],
    ['Boundary’s browser', { kind: 'panel', request: { tab: 'browser' } }],
    ["Boundary's browser", { kind: 'panel', request: { tab: 'browser' } }],
    ['Coding folders', { kind: 'panel', request: { tab: 'coding' } }],
    ['Stop agents', { kind: 'section', id: 'settings-reach' }],
    ['Replace tokens', { kind: 'panel', request: { tab: 'access' } }],
    ['Theme', { kind: 'section', id: 'settings-appearance' }],
    ['Reply text', { kind: 'panel', request: { tab: 'reply-text' } }],
  ])('finds %s first', (query, go) => {
    expect(find(query)[0]?.go).toEqual(go);
  });

  it('finds private people as well as the privacy lock for “private”', () => {
    expect(find('private').map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['Trusted and private people', 'Privacy lock'])
    );
  });

  it('has an entry for every panel and every experiment’s', () => {
    const tabs = settingsIndex(everything).flatMap(({ go }) => (go.kind === 'panel' ? [go.request.tab] : []));
    expect(tabs).toEqual(expect.arrayContaining([...Object.keys(SETTINGS_PANELS), 'experiment:flags']));
  });

  it('leaves out what this computer can’t show', () => {
    expect(find('agent button', { desktopButton: false })).toEqual([]);
    expect(find('shortcut', { desktopButtonOn: false })).toEqual([]);
    expect(find('stop agent', { hostCallbacks: false })).toEqual([]);
    const names = (over: Partial<SettingsIndexContext> = {}) =>
      settingsIndex({ ...everything, ...over }).map((entry) => entry.name);
    for (const name of ['Replace tokens', 'Always-allowed grants', 'Integration keys', 'Blocked and allowed sites', 'Web search']) {
      expect(names()).toContain(name);
      expect(names({ hostCallbacks: false })).not.toContain(name);
    }
    expect(find('recent changes')[0].go).toEqual({ kind: 'panel', request: { tab: 'access' } });
    expect(find('recent changes', { hostChanges: false })).toEqual([]);
    expect(find('crash reports', { crashReports: false })).toEqual([]);
    expect(find('full access', { hostAccess: false })).toEqual([]);
  });

  it('sends sharing to Connections without a Circle, where Sharing doesn’t exist', () => {
    expect(find('share my model', { inCircle: false })[0]).toMatchObject({
      place: 'Inference › Connections',
      go: { kind: 'inference', tab: 'connections' },
    });
  });

  it('puts a name before a keyword, and a keyword before a place', () => {
    expect(find('chat')[0].name).toBe('Chat history');
    expect(find('updates')[0].name).toBe('Updates');
    expect(find('updates').at(-1)?.place).toBe('Updates');
  });
});

describe('the search on the page', () => {
  const settings: OpenSettingsRequest[] = [];
  const inference: OpenInferenceRequest[] = [];
  const commands: AppCommand[] = [];
  const Listener = (): null => {
    useOpenSettingsRequests((request) => settings.push(request));
    useOpenInferenceRequests((request) => inference.push(request));
    useAppCommand((command) => commands.push(command));
    return null;
  };

  beforeEach(async () => {
    settings.length = inference.length = commands.length = 0;
    stubElectronAPI({
      circles: { notifyPrefs: vi.fn().mockResolvedValue({ global: { enabled: true, showText: true } }) },
      onboarding: {
        getStatus: vi.fn().mockResolvedValue({ configured: false, encryptionAvailable: true, appDefault: null, slots: {} }),
      },
    });
    render(
      <>
        <Listener />
        <ProductSettingsScreen onBack={() => undefined} />
      </>
    );
    await act(async () => undefined);
  });

  const box = () => screen.getByRole('searchbox', { name: 'Search settings' }) as HTMLInputElement;
  const type = (value: string) => fireEvent.change(box(), { target: { value } });
  const results = () => within(screen.getByRole('list', { name: 'Settings found' }));

  it('stands in for the page while it has text', () => {
    expect(screen.getByRole('region', { name: 'Appearance' })).toBeTruthy();
    type('calend');
    expect(results().getByRole('button', { name: 'Calendars Services' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Appearance' })).toBeNull();
    type('');
    expect(screen.getByRole('region', { name: 'Appearance' })).toBeTruthy();
  });

  it('says when nothing matches', () => {
    type('zzz');
    expect(screen.getByRole('status').textContent).toBe('No settings match “zzz”.');
  });

  it('goes back to the page at the section of a setting that lives there', () => {
    const scrolled: Element[] = [];
    const scroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    type('theme');
    fireEvent.click(results().getAllByRole('button')[0]);
    Element.prototype.scrollIntoView = scroll;
    const heading = screen.getByRole('heading', { name: 'Appearance' });
    expect(box().value).toBe('');
    expect(scrolled).toEqual([heading]);
    expect(document.activeElement).toBe(heading);
  });

  it('opens a panel, another screen’s setting and Chat, and keeps the search', () => {
    type('release channel');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(settings).toEqual([{ tab: 'updates' }]);
    type('openrouter');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(inference).toEqual([{ tab: 'connections' }]);
    type('chat override');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(commands).toEqual(['go-chat']);
    expect(box().value).toBe('chat override');
  });

  it('finds a section heading on the page for every result that names one', () => {
    const ids = settingsIndex(everything).flatMap(({ go }) => (go.kind === 'section' ? [go.id] : []));
    for (const id of new Set(ids)) expect(document.getElementById(id)?.tagName, id).toBe('H2');
  });
});
