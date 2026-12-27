import { describe, expect, it } from 'vitest';
import { INSTALL_STEP_PLAN, installStepLabel, remoteStackMissingFeatures } from '../stackLocation';

describe('installStepLabel', () => {
  it("names Boundary's own steps with the version and host", () => {
    expect(installStepLabel('download', 'sam@homeserver.local', 'v0.3.17')).toBe('Download and check v0.3.17');
    expect(installStepLabel('copy', 'sam@homeserver.local', 'v0.3.17')).toBe('Copy to sam@homeserver.local');
  });

  it("plans install.sh's steps at v0.3.17 for a fresh install and an upgrade", () => {
    expect(INSTALL_STEP_PLAN.install).toEqual(['download', 'copy', 'check', 'verify', 'files', 'setup', 'start', 'doctor']);
    expect(INSTALL_STEP_PLAN.upgrade).toEqual([
      'download', 'copy', 'check', 'verify', 'stop', 'backup', 'files', 'setup', 'upgrade', 'doctor',
    ]);
    for (const id of [...INSTALL_STEP_PLAN.install, ...INSTALL_STEP_PLAN.upgrade]) {
      expect(installStepLabel(id, 'h', 'v')).not.toBe(id);
    }
  });

  it("names install.sh's steps", () => {
    expect(installStepLabel('backup', 'h', 'v')).toBe('Back up');
    expect(installStepLabel('setup', 'h', 'v')).toBe('Set up');
    expect(installStepLabel('start', 'h', 'v')).toBe('Start');
    expect(installStepLabel('verify', 'h', 'v')).toBe('Check the download');
  });

  it('shows an unknown step by its id', () => {
    expect(installStepLabel('migrate-db', 'h', 'v')).toBe('migrate-db');
  });
});

describe('remoteStackMissingFeatures', () => {
  it('names the features of the capabilities a remote host lacks', () => {
    expect(remoteStackMissingFeatures(true)).toBe(
      'Shared folders, coding folders, calendars on this Mac and the agent browser'
    );
  });

  it('leaves out the Mac’s calendars where there are none', () => {
    expect(remoteStackMissingFeatures(false)).toBe('Shared folders, coding folders and the agent browser');
  });
});
