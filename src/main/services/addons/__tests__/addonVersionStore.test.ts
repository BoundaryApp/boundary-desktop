import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ storeData: {} as Record<string, unknown>, writes: 0 }));

vi.mock('electron-store', () => ({
  default: class {
    get(key: string) {
      return structuredClone(h.storeData[key]);
    }
    set(key: string, value: unknown) {
      h.writes += 1;
      h.storeData[key] = structuredClone(value);
    }
  },
}));

import { readAddonVersions, updateAddonVersions, type AddonVersionRecords } from '../addonVersionStore';

const ROOT = '/Users/sam/Library/Application Support/Boundary/stack.v2/project';
const OTHER = '/Users/sam/checkout';
const REF = `n8nio/n8n:2.50.16@sha256:${'a'.repeat(64)}`;
const EMPTY: AddonVersionRecords = { installed: {}, failed: [], pending: null };

const FULL: AddonVersionRecords = {
  installed: { n8n: { key: 'N8N_IMAGE', ref: REF } },
  failed: [{ id: 'n8n', ref: REF, version: '2.50.16', at: '2026-12-28T12:00:00.000Z' }],
  pending: { id: 'twenty', key: 'TWENTY_IMAGE', ref: `twentycrm/twenty:v2.72.0@sha256:${'b'.repeat(64)}`, previous: null },
};

describe('add-on version records', () => {
  beforeEach(() => {
    for (const key of Object.keys(h.storeData)) delete h.storeData[key];
    h.writes = 0;
  });

  it('are empty before anything is recorded', () => {
    expect(readAddonVersions(ROOT)).toEqual(EMPTY);
  });

  it('are kept per stack root, whose path can contain dots', () => {
    updateAddonVersions(ROOT, () => FULL);
    expect(readAddonVersions(ROOT)).toEqual(FULL);
    expect(readAddonVersions(OTHER)).toEqual(EMPTY);
    updateAddonVersions(OTHER, (r) => ({ ...r, pending: FULL.pending }));
    expect(readAddonVersions(ROOT)).toEqual(FULL);
    expect(Object.keys(h.storeData)).toEqual(['addonVersionsByRoot']);
  });

  it('aren’t written when nothing changes', () => {
    updateAddonVersions(ROOT, (r) => r);
    expect(h.writes).toBe(0);
  });

  it('leave out what this build can’t use, so a bad record can’t stop a start', () => {
    h.storeData.addonVersionsByRoot = {
      [ROOT]: {
        installed: {
          n8n: { key: 'HERMES_AGENT_IMAGE_TAG', ref: REF },
          'calendar-pro': { key: 'CALENDAR_IMAGE', ref: REF },
          lightrag: { key: 'LIGHTRAG_IMAGE', ref: 'not an image' },
          vikunja: { key: 'VIKUNJA_IMAGE', ref: 'vikunja/vikunja:2.8.1' },
        },
        failed: [{ id: 'n8n' }, null, FULL.failed[0]],
        pending: { id: 'n8n', key: 'NEO4J_PASSWORD', ref: REF, previous: null },
      },
      [OTHER]: 'nonsense',
    };
    expect(readAddonVersions(ROOT)).toEqual({
      installed: { vikunja: { key: 'VIKUNJA_IMAGE', ref: 'vikunja/vikunja:2.8.1' } },
      failed: FULL.failed,
      pending: null,
    });
    expect(readAddonVersions(OTHER)).toEqual(EMPTY);
  });

  it('drop a pending update whose earlier value is missing', () => {
    h.storeData.addonVersionsByRoot = { [ROOT]: { pending: { id: 'n8n', key: 'N8N_IMAGE', ref: REF } } };
    expect(readAddonVersions(ROOT).pending).toBeNull();
  });
});
