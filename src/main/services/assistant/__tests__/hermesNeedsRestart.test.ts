import { describe, expect, it } from 'vitest';
import { hermesNeedsRestart } from '../hermesSettingsApply';

const none = {
  wroteStartupSettings: false,
  envChanged: false,
  restoresRunningHermes: false,
  settingsUnread: false,
  restartPending: false,
};

describe('hermesNeedsRestart', () => {
  it('needs none when nothing Hermes reads at start-up changed', () => {
    expect(hermesNeedsRestart(none)).toBe(false);
  });

  it.each(['wroteStartupSettings', 'envChanged', 'settingsUnread', 'restartPending'] as const)(
    'restarts for %s',
    (key) => {
      expect(hermesNeedsRestart({ ...none, [key]: true })).toBe(true);
    }
  );

  it('skips the restart when a cancelled apply is undone by restoring what Hermes runs', () => {
    expect(hermesNeedsRestart({ ...none, settingsUnread: true, restoresRunningHermes: true })).toBe(false);
    expect(
      hermesNeedsRestart({ ...none, settingsUnread: true, restoresRunningHermes: true, wroteStartupSettings: true })
    ).toBe(false);
  });

  it('still restarts a restore for an env change or an unfinished restart', () => {
    const restore = { ...none, settingsUnread: true, restoresRunningHermes: true };
    expect(hermesNeedsRestart({ ...restore, envChanged: true })).toBe(true);
    expect(hermesNeedsRestart({ ...restore, restartPending: true })).toBe(true);
  });
});
