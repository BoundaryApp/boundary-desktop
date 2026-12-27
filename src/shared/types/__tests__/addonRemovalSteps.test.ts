import { describe, expect, it } from 'vitest';
import { ADDON_IDS, removalStepIds } from '../addons';

// Main begins each removal with these steps and the renderer shows them before main's first
// snapshot, so both read this one function. These pin what each add-on's removal does.
describe('removalStepIds', () => {
  it('stops, removes containers and deletes Twenty, then restarts only when it was installed', () => {
    expect(removalStepIds('twenty', { installed: true, deleteImages: true })).toEqual([
      'stop',
      'remove-containers',
      'delete-data',
      'delete-keys',
      'delete-images',
      'restart',
    ]);
    expect(removalStepIds('twenty', { installed: false, deleteImages: false })).toEqual([
      'stop',
      'remove-containers',
      'delete-data',
      'delete-keys',
    ]);
  });

  it('disconnects Actual only with a remote budget, and never restarts', () => {
    expect(removalStepIds('actual', { deleteImages: true })).toEqual(['stop', 'delete-data', 'delete-images']);
    expect(removalStepIds('actual', { disconnect: true })).toEqual(['disconnect', 'stop', 'delete-data']);
  });

  it('assumes Bitwarden has an account to disconnect until main says otherwise', () => {
    expect(removalStepIds('bitwarden', {})).toEqual(['disconnect', 'stop', 'delete-data']);
    expect(removalStepIds('bitwarden', { disconnect: false, deleteImages: true })).toEqual(['stop', 'delete-data']);
  });

  it('stops and deletes data for the script add-ons, images or not', () => {
    for (const id of ['email', 'vikunja', 'n8n', 'lightrag', 'email-alias'] as const) {
      expect(removalStepIds(id, { installed: true, deleteImages: true })).toEqual(['stop', 'delete-data']);
    }
  });

  it('has a list for every add-on', () => {
    for (const id of ADDON_IDS) expect(removalStepIds(id, {})).toContain('delete-data');
  });
});
